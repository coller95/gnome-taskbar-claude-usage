/* Claude Usage — GNOME Shell extension
 *
 * Shows Claude subscription rate-limit utilisation (5-hour + weekly) in the top
 * bar. It reads the OAuth access token Claude Code stores in
 * ~/.claude/.credentials.json and calls Anthropic's usage endpoint. When the
 * token is expired it transparently refreshes it (and writes the rotated token
 * back to the credentials file) using the same OAuth flow Claude Code uses.
 *
 * Tokens are never written to the log.
 */

import GObject from 'gi://GObject';
import St from 'gi://St';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';
import Clutter from 'gi://Clutter';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';

// OAuth requests against the Anthropic API must carry this beta header
// (Claude Code sends it on both the usage GET and the token refresh POST).
const OAUTH_BETA = 'oauth-2025-04-20';

// Top-level fields the usage endpoint can return, mirroring Claude Code's own
// list. A 2xx body containing none of these is an in-band error envelope
// (the endpoint reports rate limiting that way), not usage data.
const USAGE_FIELDS = [
    'five_hour', 'seven_day', 'seven_day_oauth_apps', 'seven_day_opus',
    'seven_day_sonnet', 'cinder_cove', 'extra_usage', 'limits',
];

// Visible width of the in-menu progress bars, in pixels (kept in sync with the
// fixed width declared in stylesheet.css for .claude-bar-bg).
const BAR_W = 240;

// Refresh slightly before the stored expiry so an in-flight request never races
// the deadline.
const EXPIRY_SKEW_MS = 60 * 1000;

// The usage endpoint rate-limits pollers aggressively; on 429 we back off
// exponentially (doubling the poll interval) up to this ceiling.
const MAX_BACKOFF_SEC = 3600;
const MAX_PENALTY = 32;

function credsPath() {
    return GLib.build_filenamev([GLib.get_home_dir(), '.claude', '.credentials.json']);
}

// A typed error so the UI can distinguish auth problems (actionable by the user)
// from transient network failures (retry on next tick).
class AuthError extends Error {
    constructor(code, message) {
        super(message ?? code);
        this.code = code;
    }
}

// Server-side throttling of the usage endpoint itself: not actionable by the
// user, handled by keeping stale data and backing off.
class RateLimitError extends Error {
    constructor(retryAfterSec) {
        super('Usage endpoint is rate limited');
        this.code = 'rate-limited';
        this.retryAfterSec = retryAfterSec ?? 0;
    }
}

function readCredentials() {
    const file = Gio.File.new_for_path(credsPath());
    let contents;
    try {
        const [ok, bytes] = file.load_contents(null);
        if (!ok)
            throw new AuthError('no-credentials', 'Could not read credentials');
        contents = new TextDecoder().decode(bytes);
    } catch (e) {
        throw new AuthError('no-credentials', `Not logged in (${e.message})`);
    }
    let data;
    try {
        data = JSON.parse(contents);
    } catch (e) {
        throw new AuthError('bad-credentials', 'Credentials file is not valid JSON');
    }
    if (!data.claudeAiOauth?.accessToken)
        throw new AuthError('no-credentials', 'No Claude OAuth token found');
    return data;
}

// Atomic-ish write: Gio.replace_contents writes to a temp file and renames.
// PRIVATE keeps the file at 0600. We preserve every other key in the file and
// only touch the claudeAiOauth token fields.
function writeCredentials(data) {
    const file = Gio.File.new_for_path(credsPath());
    const text = JSON.stringify(data, null, 2);
    const bytes = new TextEncoder().encode(text);
    file.replace_contents(bytes, null, false, Gio.FileCreateFlags.PRIVATE, null);
}

function httpRequest(session, msg, cancellable) {
    return new Promise((resolve, reject) => {
        session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (sess, res) => {
            try {
                const bytes = sess.send_and_read_finish(res);
                // msg.get_status() converts the code to the Soup.Status enum,
                // which has no 429 member — GJS then throws "429 is not a
                // valid value for enumeration Status". The raw status-code
                // property is a plain guint and never throws.
                const status = msg.status_code;
                const retryAfter = Number(msg.get_response_headers()?.get_one('Retry-After') ?? 0);
                const body = bytes ? new TextDecoder().decode(bytes.get_data()) : '';
                resolve({status, body, retryAfter});
            } catch (e) {
                reject(e);
            }
        });
    });
}

function httpGetJson(session, url, token, cancellable) {
    const msg = Soup.Message.new('GET', url);
    const h = msg.get_request_headers();
    h.append('Authorization', `Bearer ${token}`);
    h.append('Content-Type', 'application/json');
    h.append('anthropic-beta', OAUTH_BETA);
    return httpRequest(session, msg, cancellable);
}

function httpPostJson(session, url, obj, cancellable) {
    const msg = Soup.Message.new('POST', url);
    msg.get_request_headers().append('anthropic-beta', OAUTH_BETA);
    const payload = new TextEncoder().encode(JSON.stringify(obj));
    msg.set_request_body_from_bytes('application/json', GLib.Bytes.new(payload));
    return httpRequest(session, msg, cancellable);
}

// Exchange the refresh token for a fresh access token, mutate `creds` in place,
// and persist it. Mirrors Claude Code's refresh: keep the old refresh token if
// the response omits a new one.
async function refreshToken(session, creds, cancellable) {
    const oauth = creds.claudeAiOauth;
    if (!oauth?.refreshToken)
        throw new AuthError('expired', 'Token expired and no refresh token available');

    const scope = (Array.isArray(oauth.scopes) && oauth.scopes.length
        ? oauth.scopes
        : ['user:inference', 'user:profile']).join(' ');

    const {status, body, retryAfter} = await httpPostJson(session, TOKEN_URL, {
        grant_type: 'refresh_token',
        refresh_token: oauth.refreshToken,
        client_id: CLIENT_ID,
        scope,
    }, cancellable);

    if (status === 429)
        throw new RateLimitError(retryAfter);
    if (status !== 200)
        throw new AuthError('refresh-failed', `Token refresh failed (HTTP ${status})`);

    let tok;
    try {
        tok = JSON.parse(body);
    } catch (e) {
        throw new AuthError('refresh-failed', 'Token refresh returned invalid JSON');
    }
    if (!tok.access_token)
        throw new AuthError('refresh-failed', 'Token refresh returned no access token');

    oauth.accessToken = tok.access_token;
    if (tok.refresh_token)
        oauth.refreshToken = tok.refresh_token;
    oauth.expiresAt = Date.now() + (tok.expires_in ?? 0) * 1000;
    if (typeof tok.scope === 'string' && tok.scope.length)
        oauth.scopes = tok.scope.split(' ');

    // Best effort: an in-memory token still works this session if the disk write
    // fails for any reason.
    try {
        writeCredentials(creds);
    } catch (e) {
        console.error(`[claude-usage] could not persist refreshed token: ${e.message}`);
    }
    return oauth;
}

// Returns the parsed usage object. Refreshes the token first if it is expired,
// and once more if the endpoint still answers 401.
async function fetchUsage(session, cancellable) {
    const creds = readCredentials();
    let oauth = creds.claudeAiOauth;

    if (!oauth.expiresAt || oauth.expiresAt - Date.now() < EXPIRY_SKEW_MS)
        oauth = await refreshToken(session, creds, cancellable);

    let {status, body, retryAfter} = await httpGetJson(session, USAGE_URL, oauth.accessToken, cancellable);
    if (status === 401) {
        oauth = await refreshToken(session, creds, cancellable);
        ({status, body, retryAfter} = await httpGetJson(session, USAGE_URL, oauth.accessToken, cancellable));
    }
    if (status === 429)
        throw new RateLimitError(retryAfter);
    if (status !== 200)
        throw new Error(`Usage endpoint returned HTTP ${status}`);

    const data = JSON.parse(body);
    if (typeof data !== 'object' || data === null)
        throw new Error('Usage endpoint returned a non-object body');
    if (!USAGE_FIELDS.some(k => k in data)) {
        // Fieldless body: the endpoint's in-band error envelope.
        if (data.error?.type === 'rate_limit_error')
            throw new RateLimitError(retryAfter);
        throw new Error('Usage endpoint returned no usage fields');
    }
    return data;
}

// ---- formatting helpers -------------------------------------------------

// Per-model weekly windows from the newer limits[] array, e.g.
// {kind: "weekly_scoped", scope: {model: {display_name: "Fable"}},
//  percent: 12, resets_at: <unix seconds>}.
function modelScopedLimits(data) {
    if (!Array.isArray(data.limits))
        return [];
    return data.limits
        .filter(l => l?.kind === 'weekly_scoped' && l.scope?.model?.display_name)
        .map(l => ({
            name: l.scope.model.display_name,
            utilization: l.percent ?? null,
            resets_at: l.resets_at ?? null,
        }));
}

function utilLevel(pct) {
    if (pct >= 80)
        return 'crit';
    if (pct >= 50)
        return 'warn';
    return 'ok';
}

// Reset timestamps arrive as ISO strings (five_hour/seven_day buckets) or as
// unix seconds (limits[] entries); accept both.
function parseReset(reset) {
    if (typeof reset === 'number' && Number.isFinite(reset))
        return reset < 1e12 ? reset * 1000 : reset;
    if (typeof reset === 'string') {
        const t = Date.parse(reset);
        return Number.isNaN(t) ? null : t;
    }
    return null;
}

function fmtReset(reset) {
    const t = parseReset(reset);
    if (t === null)
        return '';
    const diff = t - Date.now();
    // new_from_unix_local returns null (no throw) for out-of-range timestamps.
    const dt = GLib.DateTime.new_from_unix_local(Math.floor(t / 1000));
    if (!dt)
        return '';
    const when = dt.format('%a %H:%M');
    if (diff <= 0)
        return `resets now (${when})`;
    const mins = Math.floor(diff / 60000);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    let rel;
    if (h >= 24)
        rel = `${Math.floor(h / 24)}d ${h % 24}h`;
    else if (h > 0)
        rel = `${h}h ${m}m`;
    else
        rel = `${m}m`;
    return `resets in ${rel} (${when})`;
}

function fmtMoney(cents, currency) {
    const amount = (cents / 100).toFixed(2);
    return currency && currency !== 'USD' ? `${amount} ${currency}` : `$${amount}`;
}

// ---- UI ----------------------------------------------------------------

const ClaudeIndicator = GObject.registerClass(
class ClaudeIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.0, _('Claude Usage'));
        this._extension = extension;
        this._settings = extension.getSettings();

        this._session = new Soup.Session();
        this._session.timeout = 15;
        this._cancellable = new Gio.Cancellable();

        this._lastData = null;
        this._lastError = null;
        this._lastUpdate = 0;
        this._busy = false;
        this._timerId = 0;
        this._destroyed = false;
        this._penalty = 1;
        this._retryAfterSec = 0;

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box claude-usage-box'});
        this._icon = new St.Icon({
            icon_name: 'utilities-system-monitor-symbolic',
            style_class: 'system-status-icon claude-usage-icon',
        });
        this._label = new St.Label({
            text: '…',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'claude-usage-label',
        });
        box.add_child(this._icon);
        box.add_child(this._label);
        this.add_child(box);

        this._buildMenu();

        this._settingsChangedId = this._settings.connect('changed', (_s, key) => {
            if (key === 'refresh-interval')
                this._scheduleNext();
            else
                this._render();
        });

        this._refresh();
    }

    _buildMenu() {
        this._fiveHour = this._makeLimitRow(_('5-hour limit'));
        this.menu.addMenuItem(this._fiveHour.item);

        this._sevenDay = this._makeLimitRow(_('Weekly limit'));
        this.menu.addMenuItem(this._sevenDay.item);

        // Optional buckets (per-model weekly windows, credits) come and go with
        // the plan and the API response; their rows are created on demand and
        // inserted between the weekly row and this separator.
        this._dynRows = [];
        this._dynKeys = '';

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._statusItem = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._statusItem.label.add_style_class_name('claude-status-label');
        this.menu.addMenuItem(this._statusItem);

        const refreshItem = new PopupMenu.PopupMenuItem(_('Refresh now'));
        refreshItem.connect('activate', () => this._refresh());
        this.menu.addMenuItem(refreshItem);

        const prefsItem = new PopupMenu.PopupMenuItem(_('Settings'));
        prefsItem.connect('activate', () => this._extension.openPreferences());
        this.menu.addMenuItem(prefsItem);
    }

    _makeLimitRow(titleText) {
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const vbox = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'claude-limit-row'});

        const head = new St.BoxLayout({x_expand: true, style_class: 'claude-limit-head'});
        const title = new St.Label({text: titleText, x_expand: true, style_class: 'claude-limit-title'});
        const pct = new St.Label({text: '—', style_class: 'claude-limit-pct'});
        head.add_child(title);
        head.add_child(pct);

        const barBg = new St.BoxLayout({style_class: 'claude-bar-bg', x_expand: false});
        const barFill = new St.Widget({style_class: 'claude-bar-fill', x_expand: false});
        barBg.add_child(barFill);

        const sub = new St.Label({text: '', style_class: 'claude-limit-sub'});

        vbox.add_child(head);
        vbox.add_child(barBg);
        vbox.add_child(sub);
        item.add_child(vbox);

        return {item, title, pct, barFill, sub};
    }

    // Single-shot timer chain instead of a fixed repeating interval, so the
    // delay can stretch while the endpoint is rate limiting us.
    _scheduleNext() {
        if (this._destroyed)
            return;
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        const interval = this._settings.get_int('refresh-interval');
        let delay = Math.min(interval * this._penalty, MAX_BACKOFF_SEC);
        if (this._retryAfterSec > delay)
            delay = Math.min(this._retryAfterSec, MAX_BACKOFF_SEC);
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, delay, () => {
            this._timerId = 0;
            this._refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _refresh() {
        if (this._busy)
            return;
        this._busy = true;
        try {
            const data = await fetchUsage(this._session, this._cancellable);
            this._lastData = data;
            this._lastError = null;
            this._lastUpdate = Date.now();
            this._penalty = 1;
            this._retryAfterSec = 0;
        } catch (e) {
            if (e instanceof Gio.IOErrorEnum && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return; // extension is shutting down
            this._lastError = e;
            if (e instanceof RateLimitError) {
                this._penalty = Math.min(this._penalty * 2, MAX_PENALTY);
                this._retryAfterSec = e.retryAfterSec;
            }
            console.error(`[claude-usage] refresh failed: ${e.message}`);
        } finally {
            this._busy = false;
            // Re-arm the timer before rendering: a rendering exception must
            // not kill the poll chain (the timer is single-shot).
            this._scheduleNext();
            this._render();
        }
    }

    _pickPrimary(data) {
        const order = this._settings.get_string('primary-metric');
        const five = data.five_hour?.utilization;
        const week = data.seven_day?.utilization;
        if (order === 'seven_day' && week != null)
            return week;
        if (order === 'max') {
            const vals = [five, week,
                data.seven_day_opus?.utilization,
                data.seven_day_sonnet?.utilization,
                ...modelScopedLimits(data).map(m => m.utilization),
            ].filter(v => v != null);
            return vals.length ? Math.max(...vals) : null;
        }
        if (five != null)
            return five;
        return week ?? null;
    }

    // Rows beyond the two fixed ones, in display order. Each descriptor is
    // {key, title, metric: {utilization, resets_at}, sub?} where `sub`
    // overrides the default reset-countdown subtitle.
    _dynDescriptors(data) {
        const rows = [];
        if (data.seven_day_opus != null) {
            rows.push({key: 'opus', title: _('Weekly — Opus'), metric: data.seven_day_opus});
        }
        if (data.seven_day_sonnet != null) {
            rows.push({key: 'sonnet', title: _('Weekly — Sonnet'), metric: data.seven_day_sonnet});
        }
        for (const m of modelScopedLimits(data)) {
            rows.push({
                key: `model:${m.name}`,
                title: `${_('Weekly')} — ${m.name}`,
                metric: {utilization: m.utilization, resets_at: m.resets_at},
            });
        }
        if (data.cinder_cove != null) {
            const expiry = parseReset(data.cinder_cove.resets_at);
            const dt = expiry !== null
                ? GLib.DateTime.new_from_unix_local(Math.floor(expiry / 1000))
                : null;
            const when = dt ? dt.format('%b %-d') : null;
            rows.push({
                key: 'cinder-cove',
                title: _('Claude Code credit'),
                metric: data.cinder_cove,
                sub: when ? `${_('One-time credit · expires')} ${when}` : _('One-time credit'),
            });
        }
        const eu = data.extra_usage;
        if (eu?.is_enabled) {
            const pct = eu.utilization
                ?? (eu.monthly_limit > 0 ? eu.used_credits / eu.monthly_limit * 100 : null);
            rows.push({
                key: 'extra-usage',
                title: _('Usage credits'),
                metric: {utilization: pct},
                sub: eu.monthly_limit > 0
                    ? `${fmtMoney(eu.used_credits ?? 0, eu.currency)} ${_('of')} ${fmtMoney(eu.monthly_limit, eu.currency)} ${_('this month')}`
                    : _('Unlimited'),
            });
        }
        return rows;
    }

    _syncDynRows(descriptors) {
        const keys = descriptors.map(d => d.key).join('|');
        if (keys !== this._dynKeys) {
            for (const {row} of this._dynRows)
                row.item.destroy();
            this._dynRows = [];
            descriptors.forEach((d, i) => {
                const row = this._makeLimitRow(d.title);
                this.menu.addMenuItem(row.item, 2 + i);
                this._dynRows.push({key: d.key, row});
            });
            this._dynKeys = keys;
        }
        descriptors.forEach((d, i) => {
            this._updateRow(this._dynRows[i].row, d.metric, d.sub);
        });
    }

    _render() {
        // A pending _refresh() can resolve/reject after destroy(); its finally
        // block still calls _render(). Bail before touching destroyed actors.
        if (this._destroyed)
            return;
        const showLabel = this._settings.get_boolean('show-label');
        this._label.visible = showLabel;

        if (this._lastError && !this._lastData) {
            const code = this._lastError.code;
            const rateLimited = code === 'rate-limited';
            this._label.text = rateLimited ? '?' : '!';
            this._icon.style_class = rateLimited
                ? 'system-status-icon claude-usage-icon claude-warn'
                : 'system-status-icon claude-usage-icon claude-crit';
            this._statusItem.label.text = code === 'no-credentials'
                ? _('Not logged in — run `claude` once')
                : code === 'expired' || code === 'refresh-failed'
                    ? _('Auth expired — run `claude` to re-login')
                    : rateLimited
                        ? _('Rate limited by usage endpoint — backing off')
                        : `${_('Error')}: ${this._lastError.message}`;
            this._updateRow(this._fiveHour, null);
            this._updateRow(this._sevenDay, null);
            this._syncDynRows([]);
            return;
        }

        const data = this._lastData;
        if (!data) {
            this._label.text = '…';
            return;
        }

        const primary = this._pickPrimary(data);
        if (primary == null) {
            this._label.text = '?';
            this._icon.style_class = 'system-status-icon claude-usage-icon';
        } else {
            const p = Math.round(primary);
            this._label.text = `${p}%`;
            this._icon.style_class = `system-status-icon claude-usage-icon claude-${utilLevel(p)}`;
        }

        this._updateRow(this._fiveHour, data.five_hour);
        this._updateRow(this._sevenDay, data.seven_day);
        this._syncDynRows(this._dynDescriptors(data));

        const when = GLib.DateTime.new_from_unix_local(Math.floor(this._lastUpdate / 1000)).format('%H:%M:%S');
        let status = `${_('Updated')} ${when}`;
        if (this._lastError) {
            status += this._lastError.code === 'rate-limited'
                ? `  ·  ${_('rate limited — backing off')}`
                : `  ·  ${_('stale')}`;
        }
        this._statusItem.label.text = status;
    }

    _updateRow(row, metric, subOverride) {
        if (!metric || metric.utilization == null) {
            row.pct.text = '—';
            row.sub.text = subOverride ?? '';
            row.barFill.set_style('width: 0px;');
            row.barFill.style_class = 'claude-bar-fill';
            return;
        }
        const pct = Math.round(metric.utilization);
        const level = utilLevel(pct);
        row.pct.text = `${pct}%`;
        row.pct.style_class = `claude-limit-pct claude-${level}`;
        row.sub.text = subOverride ?? fmtReset(metric.resets_at);
        const px = Math.max(0, Math.min(BAR_W, Math.round((pct / 100) * BAR_W)));
        row.barFill.set_style(`width: ${px}px;`);
        row.barFill.style_class = `claude-bar-fill claude-bar-${level}`;
    }

    destroy() {
        this._destroyed = true;
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        if (this._settingsChangedId) {
            this._settings.disconnect(this._settingsChangedId);
            this._settingsChangedId = 0;
        }
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._session) {
            this._session.abort();
            this._session = null;
        }
        super.destroy();
    }
});

export default class ClaudeUsageExtension extends Extension {
    enable() {
        this._indicator = new ClaudeIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
