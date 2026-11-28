import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class LiquidGlassDockPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(600, 720);

        const spin = (group, key, title, subtitle, lower, upper, step, digits = 0) => {
            const row = new Adw.SpinRow({
                title, subtitle, digits,
                adjustment: new Gtk.Adjustment({
                    lower, upper,
                    step_increment: step,
                    page_increment: step * 5,
                }),
            });
            settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
            group.add(row);
        };

        const toggle = (group, key, title, subtitle) => {
            const row = new Adw.SwitchRow({title, subtitle});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            group.add(row);
        };

        const choice = (group, key, title, subtitle, options) => {
            const row = new Adw.ComboRow({
                title, subtitle,
                model: Gtk.StringList.new(options.map(o => o[1])),
            });
            const current = settings.get_string(key);
            row.selected = Math.max(0, options.findIndex(o => o[0] === current));
            row.connect('notify::selected', () => settings.set_string(key, options[row.selected][0]));
            group.add(row);
        };

        const page = (title, icon) => {
            const p = new Adw.PreferencesPage({title, icon_name: icon});
            window.add(p);
            return p;
        };
        const group = (p, title, description = '') => {
            const g = new Adw.PreferencesGroup({title, description});
            p.add(g);
            return g;
        };

        // ------------------------------------------------ Behaviour
        const behaviour = page('Behaviour', 'preferences-system-symbolic');

        const vis = group(behaviour, 'Visibility');
        choice(vis, 'visibility', 'Dock visibility',
            'Move the pointer to the bottom edge to reveal a hidden dock', [
                ['always', 'Always visible'],
                ['smart', 'Smart hide (when a window overlaps the dock)'],
                ['autohide', 'Always auto-hide'],
            ]);
        toggle(vis, 'hide-in-fullscreen', 'Hide in fullscreen',
            'Hide the dock while an application is fullscreen');
        toggle(vis, 'reserve-space', 'Reserve screen space',
            'Maximised windows stop above the dock instead of going underneath it. ' +
            'Only applies when the dock is always visible.');
        spin(vis, 'hide-delay', 'Hide delay', 'Milliseconds before an auto-hide dock slides away', 0, 3000, 50);

        const ov = group(behaviour, 'Overview',
            "GNOME's own dash is moved out of sight and this dock is shown in its place. " +
            'Drag apps from the app grid onto the dock to pin them.');
        toggle(ov, 'replace-overview-dash', "Replace GNOME's Overview dash", 'Use this dock inside the Overview');

        const items = group(behaviour, 'Items');
        toggle(items, 'show-apps-button', 'Show Applications button', 'Launcher at the start of the dock');
        toggle(items, 'show-running-apps', 'Show running apps', 'Also show apps that are not pinned');
        toggle(items, 'show-trash', 'Show Trash', 'Trash at the end of the dock');
        toggle(items, 'show-labels', 'Show app names', 'Tooltip above the hovered icon');
        toggle(items, 'drag-to-unpin', 'Drag off to unpin',
            'Drag pinned icons to reorder them. Dropping one well above the dock unpins it.');
        toggle(items, 'bounce-on-launch', 'Bounce on launch', 'Icons bounce while an app is starting');
        choice(items, 'indicator-style', 'Running indicator', 'Marker under apps that are open', [
            ['dot', 'Dot'],
            ['pill', 'Pill'],
            ['none', 'None'],
        ]);

        // ------------------------------------------------ Appearance
        const look = page('Appearance', 'preferences-desktop-appearance-symbolic');

        const glass = group(look, 'Glass');

        const colorRow = new Adw.ActionRow({
            title: 'Glass tint',
            subtitle: 'White for frosted glass, black or a colour for smoked / tinted glass',
        });
        const ColorBtn = Gtk.ColorDialogButton ? Gtk.ColorDialogButton : null;
        let colorBtn;
        if (ColorBtn) {
            colorBtn = new Gtk.ColorDialogButton({
                dialog: new Gtk.ColorDialog({with_alpha: false}),
                valign: Gtk.Align.CENTER,
            });
        } else {
            colorBtn = new Gtk.ColorButton({valign: Gtk.Align.CENTER, use_alpha: false});
        }
        const rgba = new Gdk.RGBA();
        if (!rgba.parse(settings.get_string('tint-color')))
            rgba.parse('rgb(255,255,255)');
        colorBtn.set_rgba(rgba);
        colorBtn.connect('notify::rgba', () =>
            settings.set_string('tint-color', colorBtn.get_rgba().to_string()));

        const reset = new Gtk.Button({
            icon_name: 'edit-undo-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Reset to white',
            css_classes: ['flat'],
        });
        reset.connect('clicked', () => {
            const white = new Gdk.RGBA();
            white.parse('rgb(255,255,255)');
            colorBtn.set_rgba(white);
        });
        colorRow.add_suffix(reset);
        colorRow.add_suffix(colorBtn);
        glass.add(colorRow);

        spin(glass, 'glass-opacity', 'Glass opacity', '0 = fully clear, 100 = solid', 0, 100, 1);
        spin(glass, 'corner-radius', 'Corner radius', 'Percent of the icon size', 10, 80, 1);
        choice(glass, 'blur-mode', 'Background blur',
            'Wallpaper: rounded blur of the wallpaper (exact while the dock sits over the desktop). ' +
            'Behind windows: blurs everything behind the dock, but GNOME can only do this as a rectangle.', [
                ['off', 'Off'],
                ['wallpaper', 'Wallpaper (rounded, experimental)'],
                ['behind', 'Behind windows (rectangular)'],
            ]);

        const layout = group(look, 'Size and spacing');
        spin(layout, 'icon-size', 'Icon size', 'Resting size in pixels', 32, 96, 2);
        spin(layout, 'icon-spacing', 'Icon spacing', 'Gap between icons in pixels', 0, 30, 1);
        spin(layout, 'bottom-margin', 'Bottom margin', 'Gap to the screen edge in pixels', 0, 80, 1);

        // ------------------------------------------------ Animation
        const anim = page('Animation', 'media-playback-start-symbolic');
        const hover = group(anim, 'Hover magnification');
        spin(hover, 'magnification', 'Magnification', 'Maximum zoom of the icon under the pointer (1.00 = off)', 1.0, 2.5, 0.05, 2);
        spin(hover, 'spread', 'Spread', 'How wide the zoom "wave" is, in pixels', 30, 160, 5);

        const speed = group(anim, 'Speed',
            'Animations are skipped automatically when "Reduce animation" is on in your system settings.');
        spin(speed, 'animation-speed', 'Animation speed', 'Percent. Higher is snappier', 25, 300, 5);
    }
}
