# Claude Usage — GNOME top-bar applet

Shows your Claude subscription rate-limit utilisation in the GNOME top bar:

- **5-hour limit** — % of the rolling 5-hour window used, with reset countdown
- **Weekly limit** — % of the 7-day window used, with reset date
- per-model weekly rows (Opus / Sonnet, plus any server-defined model buckets
  from the newer `limits[]` array, e.g. Fable) appear automatically when your
  plan reports them
- **Usage credits** — monthly extra-usage spend ($used / $limit) when enabled
- **Claude Code credit** — one-time promotional credit with its expiry date,
  when your account has one

The panel button shows one number (default: the 5-hour %), colour-coded:
green < 50 %, orange < 80 %, red ≥ 80 %.

![panel](docs/panel.png)

## How it works

It reuses the credentials Claude Code already stores on this machine:

1. Reads the OAuth access token from `~/.claude/.credentials.json`.
2. Calls `GET https://api.anthropic.com/api/oauth/usage` — the same endpoint
   the `/usage` command in Claude Code uses.
3. If the access token is expired, it refreshes it via
   `POST https://platform.claude.com/v1/oauth/token` (the standard Claude Code
   OAuth refresh) and writes the rotated token back to the credentials file.

No tokens are ever logged. Nothing is sent anywhere except Anthropic's own
endpoints. There is no separate API key — it rides on your existing Claude Code
login.

> **Note:** this relies on an undocumented endpoint and the on-disk credential
> format. Both could change in a future Claude Code release; if the panel shows
> `!`, run `claude` once to re-login and check the logs.

### Rate limiting

Anthropic now rate-limits the usage endpoint aggressively (HTTP 429, sometimes
delivered in-band as a 200 with an `{"error": ...}` body). The extension
handles this by keeping the last good numbers on screen, marking the dropdown
status `rate limited — backing off`, and doubling its poll interval (up to
1 hour) until a request succeeds. Claude Code itself only hits this endpoint
when you open `/usage`, so keep the refresh interval modest.

## Requirements

- GNOME Shell 45–48 (developed on 46)
- libsoup 3 (`Soup-3.0` typelib — present on any modern GNOME)
- An active Claude Code login (`~/.claude/.credentials.json` must exist)

## Install

```bash
./install.sh
```

Then reload the shell and enable:

- **X11:** `Alt`+`F2` → type `r` → `Enter`, then
  `gnome-extensions enable claude-usage@extensions`
- **Wayland:** log out and back in, then
  `gnome-extensions enable claude-usage@extensions`

Open settings with `gnome-extensions prefs claude-usage@extensions`.

## Settings

| Setting            | Default     | Notes                                            |
|--------------------|-------------|--------------------------------------------------|
| Refresh interval   | 600 s       | 30–3600 s; doubled automatically while rate-limited |
| Panel metric       | 5-hour      | 5-hour / weekly / whichever is higher (incl. per-model buckets) |
| Show percentage    | on          | toggles the number beside the icon               |

## Troubleshooting

```bash
# follow the shell log
journalctl -f -o cat /usr/bin/gnome-shell | grep -i claude-usage
```

- **`Not logged in`** — `~/.claude/.credentials.json` missing; run `claude`.
- **`Auth expired`** — refresh failed; run `claude` to re-login.
- **`stale`** in the dropdown — a poll failed (network); last value is kept and
  it retries on the next tick.
- **`rate limited — backing off`** — the endpoint returned 429; cached numbers
  stay visible and polling slows down until it recovers. A `?` panel label
  means it was rate-limited before the first successful fetch.

## Uninstall

```bash
gnome-extensions disable claude-usage@extensions
rm -rf ~/.local/share/gnome-shell/extensions/claude-usage@extensions
```
