import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class ClaudeUsagePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup({
            title: _('Claude Usage'),
            description: _('Polls the local Claude Code OAuth token against Anthropic’s usage endpoint.'),
        });
        page.add(group);

        // Refresh interval
        const interval = new Adw.SpinRow({
            title: _('Refresh interval'),
            subtitle: _('Seconds between updates'),
            adjustment: new Gtk.Adjustment({
                lower: 30,
                upper: 3600,
                step_increment: 30,
                page_increment: 60,
                value: settings.get_int('refresh-interval'),
            }),
        });
        settings.bind('refresh-interval', interval, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(interval);

        // Primary metric shown in the panel
        const metrics = new Gtk.StringList();
        metrics.append(_('5-hour limit'));
        metrics.append(_('Weekly limit'));
        metrics.append(_('Whichever is higher'));
        const metricKeys = ['five_hour', 'seven_day', 'max'];

        const metricRow = new Adw.ComboRow({
            title: _('Panel metric'),
            subtitle: _('Which utilisation % to show in the top bar'),
            model: metrics,
            selected: Math.max(0, metricKeys.indexOf(settings.get_string('primary-metric'))),
        });
        metricRow.connect('notify::selected', () => {
            settings.set_string('primary-metric', metricKeys[metricRow.selected]);
        });
        group.add(metricRow);

        // Show numeric label toggle
        const showLabel = new Adw.SwitchRow({
            title: _('Show percentage label'),
            subtitle: _('Display the number next to the icon'),
        });
        settings.bind('show-label', showLabel, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(showLabel);

        window.add(page);
    }
}
