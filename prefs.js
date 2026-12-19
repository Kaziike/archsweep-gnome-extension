import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const PANEL_POSITIONS = ['left', 'center', 'right'];

export default class ArchSweepPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(520, 520);

        const page = new Adw.PreferencesPage({
            title: 'ArchSweep',
            icon_name: 'preferences-system-symbolic',
        });
        window.add(page);

        // Group 1: Top Bar appearance
        const topBarGroup = new Adw.PreferencesGroup({
            title: 'Thanh trên cùng (Top Bar)',
            description: 'Tùy chỉnh vị trí và thành phần hiển thị trên GNOME Top Bar',
        });
        page.add(topBarGroup);

        const posModel = new Gtk.StringList({
            strings: ['Trái (Left)', 'Giữa (Center)', 'Phải (Right)'],
        });
        const posRow = new Adw.ComboRow({
            title: 'Vị trí trên Top Bar',
            model: posModel,
        });
        const syncPos = () => {
            const cur = settings.get_string('panel-position');
            const idx = PANEL_POSITIONS.indexOf(cur);
            posRow.selected = idx >= 0 ? idx : 2;
        };
        syncPos();
        posRow.connect('notify::selected', () => {
            const target = PANEL_POSITIONS[posRow.selected] ?? 'right';
            if (settings.get_string('panel-position') !== target)
                settings.set_string('panel-position', target);
        });
        settings.connect('changed::panel-position', syncPos);
        topBarGroup.add(posRow);

        const showIconRow = new Adw.SwitchRow({
            title: 'Hiển thị biểu tượng ArchSweep',
        });
        settings.bind('show-icon', showIconRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        topBarGroup.add(showIconRow);

        const showRamRow = new Adw.SwitchRow({
            title: 'Hiển thị % RAM',
        });
        settings.bind('show-ram', showRamRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        topBarGroup.add(showRamRow);

        const showSwapRow = new Adw.SwitchRow({
            title: 'Hiển thị % Swap / ZRAM',
        });
        settings.bind('show-swap', showSwapRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        topBarGroup.add(showSwapRow);

        // Group 2: Monitoring & Thresholds
        const monitorGroup = new Adw.PreferencesGroup({
            title: 'Giám sát & Cảnh báo',
            description: 'Tần suất làm mới và ngưỡng cảnh báo trên thanh Top Bar',
        });
        page.add(monitorGroup);

        const intervalRow = new Adw.SpinRow({
            title: 'Tần suất cập nhật (giây)',
            subtitle: 'Mặc định 3 giây, gọi archsweep status --json bất đồng bộ',
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 60,
                step_increment: 1,
                page_increment: 5,
            }),
        });
        settings.bind('refresh-interval', intervalRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        monitorGroup.add(intervalRow);

        const ramWarnRow = new Adw.SpinRow({
            title: 'Ngưỡng cảnh báo RAM (%)',
            subtitle: 'Đổi màu và hiện chấm cảnh báo khi RAM vượt ngưỡng này',
            adjustment: new Gtk.Adjustment({
                lower: 50,
                upper: 99,
                step_increment: 1,
                page_increment: 5,
            }),
        });
        settings.bind('ram-warning-threshold', ramWarnRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        monitorGroup.add(ramWarnRow);

        const junkWarnRow = new Adw.SpinRow({
            title: 'Ngưỡng cảnh báo rác (MiB)',
            subtitle: 'Hiện chấm cảnh báo khi dung lượng rác an toàn vượt ngưỡng',
            adjustment: new Gtk.Adjustment({
                lower: 256,
                upper: 20480,
                step_increment: 256,
                page_increment: 1024,
            }),
        });
        settings.bind('junk-warning-mb', junkWarnRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        monitorGroup.add(junkWarnRow);
    }
}
