import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import { getBoxLayoutParams, setScrollChild } from './shellCompat.js';

const VBAR_HEIGHT = 38;
const HBAR_WIDTH = 312;
const DISK_BAR_WIDTH = 332;
const STALE_SCAN_SECONDS = 300;

function formatKiB(kib) {
    return formatBytes(Math.max(0, Number(kib) || 0) * 1024);
}

function formatBytes(bytes) {
    const b = Math.max(0, Number(bytes) || 0);
    const gib = 1024 * 1024 * 1024;
    const mib = 1024 * 1024;
    const kib = 1024;
    if (b >= gib)
        return `${(b / gib).toFixed(1)} GiB`;
    if (b >= mib)
        return `${(b / mib).toFixed(1)} MiB`;
    if (b >= kib)
        return `${(b / kib).toFixed(0)} KiB`;
    return `${Math.round(b)} B`;
}

function shortenPath(path) {
    const home = GLib.get_home_dir();
    if (home && path.startsWith(home))
        return `~${path.slice(home.length)}`;
    return path;
}

function makeEllipsizedLabel(props) {
    const label = new St.Label(props);
    label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return label;
}

function resolveArchSweepBinary() {
    const onPath = GLib.find_program_in_path('archsweep');
    if (onPath)
        return onPath;

    const candidates = [
        GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'archsweep']),
        '/usr/local/bin/archsweep',
        '/usr/bin/archsweep',
    ];
    for (const path of candidates) {
        if (GLib.file_test(path, GLib.FileTest.IS_EXECUTABLE))
            return path;
    }
    return null;
}

/** Vertical pill gauge (38px tall) matching PC Manager's Home Boost card */
class VerticalMeter extends St.BoxLayout {
    static {
        GObject.registerClass(this);
    }

    constructor() {
        super({
            style_class: 'archsweep-vtrack',
            y_align: Clutter.ActorAlign.CENTER,
            ...getBoxLayoutParams(true),
        });

        this._spacer = new St.Widget({ y_expand: true });
        this._fill = new St.Widget({
            style_class: 'archsweep-vfill',
            height: 0,
        });
        this.add_child(this._spacer);
        this.add_child(this._fill);
    }

    setRatio(ratio, stateClass = null) {
        const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
        this._fill.remove_style_class_name('archsweep-bar-warning');
        this._fill.remove_style_class_name('archsweep-bar-critical');
        if (stateClass)
            this._fill.add_style_class_name(stateClass);
        const h = clamped > 0 ? Math.max(4, Math.round(VBAR_HEIGHT * clamped)) : 0;
        this._fill.height = h;
    }
}

/** Horizontal progress bar without allocation-loop mutations */
class HorizontalBar extends St.Widget {
    static {
        GObject.registerClass(this);
    }

    constructor(trackClass, fillClass, maxWidth) {
        super({ style_class: trackClass });
        this._maxWidth = maxWidth;
        this._fill = new St.Widget({
            style_class: fillClass,
            width: 0,
        });
        this.add_child(this._fill);
    }

    setRatio(ratio, stateClass = null) {
        const clamped = Math.max(0, Math.min(1, Number(ratio) || 0));
        this._fill.remove_style_class_name('archsweep-bar-warning');
        this._fill.remove_style_class_name('archsweep-bar-critical');
        if (stateClass)
            this._fill.add_style_class_name(stateClass);
        this._fill.width = Math.round(this._maxWidth * clamped);
    }
}

class ArchSweepIndicator extends PanelMenu.Button {
    static {
        GObject.registerClass(this);
    }

    constructor(extension) {
        super(0.5, 'ArchSweep');

        this._extension = extension;
        this._settings = extension.getSettings();
        this._cancellable = new Gio.Cancellable();
        this._timeoutId = 0;
        this._busy = false;
        this._polling = false;
        this._lastScanEpoch = 0;

        this._activeTab = 'home'; // 'home' | 'health' | 'storage' | 'apps'
        this._subView = null;     // null | 'deep-clean' | 'builds' | 'large-files' | 'processes' | 'startup' | 'heavy-apps' | 'orphans' | 'failed-units' | 'symlinks' | 'history'

        this._status = null;
        this._scanReport = null;
        this._buildsReport = null;
        this._largeFilesReport = null;
        this._heavyAppsReport = null;
        this._processes = null;
        this._startupApps = null;
        this._orphansReport = null;
        this._failedUnits = null;
        this._symlinks = null;
        this._history = null;
        this._bannerText = '';

        this._navButtons = {};

        this._buildPanelButton();
        this._buildPopupMenu();
        this._bindSettings();

        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen) {
                this._pollStatus();
                const now = Math.floor(Date.now() / 1000);
                if (now - this._lastScanEpoch >= STALE_SCAN_SECONDS)
                    this._backgroundSafeScan();
            }
        });

        this._restartTimer();
        this._pollStatus();
    }

    _buildPanelButton() {
        const box = new St.BoxLayout({
            style_class: 'archsweep-panel-box',
            ...getBoxLayoutParams(false),
        });
        this.add_child(box);

        const iconFile = this._extension.dir.get_child('icons').get_child('archsweep-symbolic.svg');
        this._brandGicon = new Gio.FileIcon({ file: iconFile });

        this._panelIcon = new St.Icon({
            style_class: 'system-status-icon archsweep-panel-icon',
            gicon: this._brandGicon,
        });
        box.add_child(this._panelIcon);

        this._ramPanelLabel = new St.Label({
            style_class: 'archsweep-panel-label',
            text: '--%',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(this._ramPanelLabel);

        this._swapPanelLabel = new St.Label({
            style_class: 'archsweep-panel-label',
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(this._swapPanelLabel);

        this._alertDot = new St.Widget({
            style_class: 'archsweep-panel-dot',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        box.add_child(this._alertDot);
    }

    _buildPopupMenu() {
        const section = new PopupMenu.PopupMenuSection();

        const shell = new St.BoxLayout({
            style_class: 'archsweep-shell',
            ...getBoxLayoutParams(true),
        });
        section.actor.add_child(shell);

        // 1. Top Title Bar
        const topbar = new St.BoxLayout({
            style_class: 'archsweep-topbar',
            x_expand: true,
            ...getBoxLayoutParams(false),
        });
        shell.add_child(topbar);

        topbar.add_child(new St.Icon({
            style_class: 'archsweep-brand-icon',
            gicon: this._brandGicon,
        }));
        topbar.add_child(new St.Label({
            style_class: 'archsweep-brand-title',
            text: 'ArchSweep',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        this._refreshBtn = new St.Button({
            style_class: 'button archsweep-icon-btn',
            can_focus: true,
            child: new St.Icon({ icon_name: 'view-refresh-symbolic' }),
        });
        this._refreshBtn.connect('clicked', () => this._refreshCurrentView());
        topbar.add_child(this._refreshBtn);

        const openGuiBtn = new St.Button({
            style_class: 'button archsweep-icon-btn',
            can_focus: true,
            child: new St.Icon({ icon_name: 'window-new-symbolic' }),
        });
        openGuiBtn.connect('clicked', () => {
            this.menu.close();
            this._launchGui();
        });
        topbar.add_child(openGuiBtn);

        // 2. Split Body (Left Icon Rail + Right Content Stage)
        const body = new St.BoxLayout({
            style_class: 'archsweep-body',
            x_expand: true,
            ...getBoxLayoutParams(false),
        });
        shell.add_child(body);

        // Left Navigation Rail
        const rail = new St.BoxLayout({
            style_class: 'archsweep-rail',
            y_expand: true,
            ...getBoxLayoutParams(true),
        });
        body.add_child(rail);

        const navDefs = [
            { id: 'home', label: 'Home', icon: 'go-home-symbolic' },
            { id: 'health', label: 'Health', icon: 'security-high-symbolic' },
            { id: 'storage', label: 'Storage', icon: 'drive-harddisk-symbolic' },
            { id: 'apps', label: 'Apps', icon: 'view-app-grid-symbolic' },
        ];
        for (const def of navDefs) {
            const btn = this._makeRailButton(def.label, def.icon, () => {
                this._activeTab = def.id;
                this._subView = null;
                this._syncRailActive();
                this._renderPage();
            });
            this._navButtons[def.id] = btn;
            rail.add_child(btn);
        }

        rail.add_child(new St.Widget({ y_expand: true }));

        rail.add_child(this._makeRailButton('Settings', 'preferences-system-symbolic', () => {
            this.menu.close();
            this._extension.openPreferences();
        }));
        rail.add_child(this._makeRailButton('Desktop', 'window-new-symbolic', () => {
            this.menu.close();
            this._launchGui();
        }));

        // Right Content Stage
        const stageFrame = new St.BoxLayout({
            style_class: 'archsweep-stage-frame',
            x_expand: true,
            y_expand: true,
            ...getBoxLayoutParams(true),
        });
        body.add_child(stageFrame);

        this._bannerLabel = new St.Label({
            style_class: 'archsweep-status-banner',
            text: '',
            visible: false,
        });
        this._bannerLabel.clutter_text.line_wrap = true;
        stageFrame.add_child(this._bannerLabel);

        this._scrollView = new St.ScrollView({
            style_class: 'archsweep-scroll vfade',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            y_expand: true,
        });
        this._pageBox = new St.BoxLayout({
            style_class: 'archsweep-page',
            x_expand: true,
            ...getBoxLayoutParams(true),
        });
        setScrollChild(this._scrollView, this._pageBox);
        stageFrame.add_child(this._scrollView);

        this.menu.addMenuItem(section);

        this._syncRailActive();
        this._renderPage();
    }

    _makeRailButton(label, iconName, onClick) {
        const row = new St.BoxLayout({
            style_class: 'archsweep-nav-btn-row',
            x_expand: true,
            ...getBoxLayoutParams(false),
        });

        const indicator = new St.Widget({
            style_class: 'archsweep-nav-indicator',
            y_align: Clutter.ActorAlign.CENTER,
        });
        row.add_child(indicator);

        const content = new St.BoxLayout({
            style_class: 'archsweep-nav-content',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            ...getBoxLayoutParams(true),
        });
        content.add_child(new St.Icon({
            style_class: 'archsweep-nav-icon',
            icon_name: iconName,
            x_align: Clutter.ActorAlign.CENTER,
        }));
        content.add_child(new St.Label({
            style_class: 'archsweep-nav-label',
            text: label,
            x_align: Clutter.ActorAlign.CENTER,
        }));
        row.add_child(content);

        const btn = new St.Button({
            style_class: 'archsweep-nav-btn',
            can_focus: true,
            x_expand: true,
            child: row,
        });
        btn.connect('clicked', onClick);
        return btn;
    }

    _syncRailActive() {
        for (const [id, btn] of Object.entries(this._navButtons)) {
            if (id === this._activeTab)
                btn.add_style_class_name('active');
            else
                btn.remove_style_class_name('active');
        }
    }

    _setBanner(text) {
        this._bannerText = text || '';
        this._bannerLabel.text = this._bannerText;
        this._bannerLabel.visible = this._bannerText.length > 0;
    }

    _setBusy(busy, msg = '') {
        this._busy = busy;
        this._refreshBtn.reactive = !busy;
        this._refreshBtn.opacity = busy ? 130 : 255;
        if (msg)
            this._setBanner(msg);
        else if (!busy)
            this._setBanner('');
    }

    _openSubView(tab, subView, loaderFn = null) {
        this._activeTab = tab;
        this._subView = subView;
        this._syncRailActive();
        this._renderPage();
        if (loaderFn)
            loaderFn();
    }

    _renderPage() {
        this._pageBox.destroy_all_children();

        if (this._subView) {
            this._renderSubView();
            return;
        }

        switch (this._activeTab) {
        case 'home':
            this._renderHomeTab();
            break;
        case 'health':
            this._renderHealthTab();
            break;
        case 'storage':
            this._renderStorageTab();
            break;
        case 'apps':
            this._renderAppsTab();
            break;
        }
    }

    /* ==================== TAB 1: HOME (Matches Image 1) ==================== */
    _renderHomeTab() {
        const mem = this._status?.memory;
        const disk = this._status?.disk;
        const ramPct = mem ? Math.round(mem.ram_percent) : 0;
        const ramThreshold = this._settings.get_int('ram-warning-threshold');

        const safeJunk = this._status?.last_scan?.safe_reclaimable_bytes ?? 0;
        const buildBytes = this._status?.last_analyze?.build_artifacts_bytes ?? 0;
        const tempAndBuild = safeJunk + buildBytes;
        const historyFreed = this._status?.total_freed_history_bytes ?? 0;

        // Hero Card: System Boost
        const boostCard = new St.BoxLayout({
            style_class: 'archsweep-card',
            x_expand: true,
            ...getBoxLayoutParams(true),
        });
        this._pageBox.add_child(boostCard);

        const boostHdr = new St.BoxLayout({
            style_class: 'archsweep-card-header',
            x_expand: true,
            ...getBoxLayoutParams(false),
        });
        boostHdr.add_child(new St.Icon({
            style_class: 'archsweep-card-icon',
            icon_name: 'system-run-symbolic',
        }));
        boostHdr.add_child(new St.Label({
            style_class: 'archsweep-card-title',
            text: 'System boost',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        if (mem?.zram) {
            boostHdr.add_child(new St.Label({
                style_class: 'archsweep-badge archsweep-badge-accent',
                text: `ZRAM ${mem.zram.algorithm}`,
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        boostCard.add_child(boostHdr);

        const subRow = new St.BoxLayout({ x_expand: true, ...getBoxLayoutParams(false) });
        subRow.add_child(makeEllipsizedLabel({
            style_class: 'archsweep-card-subtitle',
            text: historyFreed > 0
                ? `${formatBytes(historyFreed)} đã được giải phóng`
                : 'Sẵn sàng tối ưu RAM & rác tạm',
            x_expand: true,
        }));
        boostCard.add_child(subRow);

        // 2-Column Vertical Pill Gauges (Signature PC Manager visual)
        const metersRow = new St.BoxLayout({
            style_class: 'archsweep-meters-row',
            x_expand: true,
            ...getBoxLayoutParams(false),
        });
        boostCard.add_child(metersRow);

        // Left Meter: Memory usage
        const ramCol = new St.BoxLayout({
            style_class: 'archsweep-meter-col',
            x_expand: true,
            ...getBoxLayoutParams(false),
        });
        const ramMeter = new VerticalMeter();
        let ramState = null;
        if (ramPct >= 93)
            ramState = 'archsweep-bar-critical';
        else if (ramPct >= ramThreshold)
            ramState = 'archsweep-bar-warning';
        ramMeter.setRatio(ramPct / 100, ramState);
        ramCol.add_child(ramMeter);

        const ramTextCol = new St.BoxLayout({
            y_align: Clutter.ActorAlign.CENTER,
            ...getBoxLayoutParams(true),
        });
        ramTextCol.add_child(new St.Label({
            style_class: 'archsweep-meter-big',
            text: mem ? `${ramPct}%` : '--%',
        }));
        ramTextCol.add_child(new St.Label({
            style_class: 'archsweep-meter-caption',
            text: 'Memory usage',
        }));
        ramCol.add_child(ramTextCol);
        metersRow.add_child(ramCol);

        // Right Meter: Temporary & Build files
        const junkCol = new St.BoxLayout({
            style_class: 'archsweep-meter-col',
            x_expand: true,
            ...getBoxLayoutParams(false),
        });
        const junkMeter = new VerticalMeter();
        const junkWarnBytes = this._settings.get_int('junk-warning-mb') * 1024 * 1024;
        const junkRatio = Math.min(1, tempAndBuild / Math.max(1, junkWarnBytes));
        junkMeter.setRatio(junkRatio, tempAndBuild >= junkWarnBytes ? 'archsweep-bar-warning' : null);
        junkCol.add_child(junkMeter);

        const junkTextCol = new St.BoxLayout({
            y_align: Clutter.ActorAlign.CENTER,
            ...getBoxLayoutParams(true),
        });
        junkTextCol.add_child(new St.Label({
            style_class: 'archsweep-meter-big',
            text: this._status?.last_scan ? formatBytes(tempAndBuild) : '--',
        }));
        junkTextCol.add_child(new St.Label({
            style_class: 'archsweep-meter-caption',
            text: 'Temporary files',
        }));
        junkCol.add_child(junkTextCol);
        metersRow.add_child(junkCol);

        // Full-width Primary Boost Button
        const boostBtn = new St.Button({
            style_class: 'archsweep-primary-btn',
            label: this._busy ? 'Đang tối ưu...' : 'Boost',
            x_expand: true,
            can_focus: true,
            reactive: !this._busy,
        });
        boostBtn.connect('clicked', () => this._runBoost());
        boostCard.add_child(boostBtn);

        // 2x2 Feature Tiles Grid (Matches Image 1 bottom 4 tiles)
        const row1 = new St.BoxLayout({
            style_class: 'archsweep-tiles-row',
            x_expand: true,
            ...getBoxLayoutParams(false),
        });
        this._pageBox.add_child(row1);

        row1.add_child(this._makeHomeTile(
            'security-high-symbolic',
            'Health check',
            'Trạng thái hệ thống',
            this._status?.helper_installed ? 'Polkit sẵn sàng' : 'Thiếu helper',
            () => {
                this._activeTab = 'health';
                this._subView = null;
                this._syncRailActive();
                this._renderPage();
            }
        ));

        row1.add_child(this._makeHomeTile(
            'view-list-symbolic',
            'Process',
            'Đang chạy',
            `${this._status?.running_processes_count ?? '--'} tiến trình`,
            () => this._openSubView('apps', 'processes', () => this._loadProcesses())
        ));

        const row2 = new St.BoxLayout({
            style_class: 'archsweep-tiles-row',
            x_expand: true,
            ...getBoxLayoutParams(false),
        });
        this._pageBox.add_child(row2);

        const diskValue = disk
            ? `${formatBytes(disk.used_bytes)}/${formatBytes(disk.total_bytes)}`
            : '--';
        row2.add_child(this._makeHomeTile(
            'edit-clear-all-symbolic',
            'Deep cleanup',
            'Root (/)',
            diskValue,
            () => {
                this._activeTab = 'storage';
                this._subView = null;
                this._syncRailActive();
                this._renderPage();
            }
        ));

        row2.add_child(this._makeHomeTile(
            'system-shutdown-symbolic',
            'Startup',
            `Khởi động: ${this._status?.boot_time_text ?? '--'}`,
            `${this._status?.startup_apps_count ?? 0} ứng dụng`,
            () => this._openSubView('apps', 'startup', () => this._loadStartupApps())
        ));

        // Compact Footer
        const footerText = buildBytes > 0
            ? `Phát hiện ${formatBytes(buildBytes)} file biên dịch (Rust/C/...) trong Storage`
            : 'Arch Linux • Quét Dry-Run an toàn mặc định';
        this._pageBox.add_child(new St.Label({
            style_class: 'archsweep-footer',
            text: footerText,
            x_align: Clutter.ActorAlign.CENTER,
        }));
    }

    _makeHomeTile(iconName, title, subtitle, accentVal, onClick) {
        const inner = new St.BoxLayout({
            style_class: 'archsweep-tile-inner',
            x_expand: true,
            ...getBoxLayoutParams(true),
        });

        const top = new St.BoxLayout({
            style_class: 'archsweep-card-header',
            ...getBoxLayoutParams(false),
        });
        top.add_child(new St.Icon({
            style_class: 'archsweep-card-icon',
            icon_name: iconName,
        }));
        top.add_child(makeEllipsizedLabel({
            style_class: 'archsweep-tile-title',
            text: title,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        inner.add_child(top);

        const bottom = new St.BoxLayout({ ...getBoxLayoutParams(true) });
        bottom.add_child(makeEllipsizedLabel({
            style_class: 'archsweep-tile-sub',
            text: subtitle,
        }));
        bottom.add_child(makeEllipsizedLabel({
            style_class: 'archsweep-accent-text',
            text: accentVal,
        }));
        inner.add_child(bottom);

        const btn = new St.Button({
            style_class: 'archsweep-tile-btn',
            x_expand: true,
            can_focus: true,
            child: inner,
        });
        btn.connect('clicked', onClick);
        return btn;
    }

    /* ==================== TAB 2: STORAGE (Matches Image 2) ==================== */
    _renderStorageTab() {
        this._pageBox.add_child(new St.Label({
            style_class: 'archsweep-page-title',
            text: 'Storage Management',
        }));

        // Disk Usage Strip (Root /)
        const disk = this._status?.disk;
        const diskBox = new St.BoxLayout({
            style_class: 'archsweep-page',
            x_expand: true,
            ...getBoxLayoutParams(true),
        });
        const diskTop = new St.BoxLayout({ x_expand: true, ...getBoxLayoutParams(false) });
        diskTop.add_child(new St.Label({
            style_class: 'archsweep-card-title',
            text: 'Arch Root (/)',
            x_expand: true,
        }));
        diskTop.add_child(new St.Label({
            style_class: 'archsweep-card-subtitle',
            text: disk
                ? `Đã dùng ${formatBytes(disk.used_bytes)} / ${formatBytes(disk.total_bytes)}`
                : '--',
        }));
        diskBox.add_child(diskTop);

        const diskBar = new HorizontalBar('archsweep-disk-track', 'archsweep-disk-fill', DISK_BAR_WIDTH);
        const diskPct = disk ? disk.used_percent : 0;
        diskBar.setRatio(
            diskPct / 100,
            diskPct >= 90 ? 'archsweep-bar-critical' : (diskPct >= 80 ? 'archsweep-bar-warning' : null)
        );
        diskBox.add_child(diskBar);
        this._pageBox.add_child(diskBox);

        // Card 1: Deep cleanup (with right-side primary action button just like Image 2!)
        const deepCard = new St.BoxLayout({
            style_class: 'archsweep-card',
            x_expand: true,
            ...getBoxLayoutParams(false),
        });
        deepCard.add_child(new St.Icon({
            style_class: 'archsweep-card-icon',
            icon_name: 'edit-clear-all-symbolic',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const deepCol = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            ...getBoxLayoutParams(true),
        });
        deepCol.add_child(new St.Label({
            style_class: 'archsweep-card-title',
            text: 'Deep cleanup',
        }));
        const safeBytes = this._status?.last_scan?.safe_reclaimable_bytes;
        deepCol.add_child(makeEllipsizedLabel({
            style_class: 'archsweep-card-subtitle',
            text: safeBytes != null
                ? `An toàn: ${formatBytes(safeBytes)} (Pacman, Journal, Trash)`
                : 'Quét rác Pacman, AUR, Journal, Trash',
        }));
        deepCard.add_child(deepCol);

        const deepBtn = new St.Button({
            style_class: 'archsweep-compact-primary-btn',
            label: this._busy ? 'Đang quét' : 'Quét',
            y_align: Clutter.ActorAlign.CENTER,
            can_focus: true,
            reactive: !this._busy,
        });
        deepBtn.connect('clicked', () => this._openSubView('storage', 'deep-clean', () => this._loadFullScan()));
        deepCard.add_child(deepBtn);
        this._pageBox.add_child(deepCard);

        // Card 2: Compiled Build Artifacts (Rust, C/C++, Node, Python, Unity...)
        const buildSummary = this._status?.last_analyze;
        this._pageBox.add_child(this._makeActionRow(
            'applications-engineering-symbolic',
            'File biên dịch (Rust, C/C++...)',
            buildSummary && buildSummary.build_artifacts_count > 0
                ? `${buildSummary.build_artifacts_count} thư mục • ${formatBytes(buildSummary.build_artifacts_bytes)}`
                : 'Quét target/, build/, CMake, *.o, node_modules',
            'go-next-symbolic',
            () => this._openSubView('storage', 'builds', () => this._loadBuilds())
        ));

        // Card 3: Manage large files (Exact Image 2 row!)
        this._pageBox.add_child(this._makeActionRow(
            'document-open-recent-symbolic',
            'Manage large files',
            buildSummary && buildSummary.large_files_count > 0
                ? `${buildSummary.large_files_count} file >= 50 MiB (${formatBytes(buildSummary.large_files_bytes)})`
                : 'Tìm file nặng (>= 50 MiB) trong $HOME',
            'go-next-symbolic',
            () => this._openSubView('storage', 'large-files', () => this._loadLargeFiles())
        ));

        // Card 4: Storage sense / Full GUI
        this._pageBox.add_child(this._makeActionRow(
            'alarm-symbolic',
            'Auto-scan & Storage sense',
            'Quét rác định kỳ hàng tuần • Mở ArchSweep GUI',
            'window-new-symbolic',
            () => {
                this.menu.close();
                this._launchGui();
            }
        ));
    }

    /* ==================== TAB 3: APPS (Matches Image 3) ==================== */
    _renderAppsTab() {
        this._pageBox.add_child(new St.Label({
            style_class: 'archsweep-page-title',
            text: 'App management',
        }));

        // Card 1: Process management
        this._pageBox.add_child(this._makeActionRow(
            'view-list-symbolic',
            'Process management',
            `${this._status?.running_processes_count ?? '--'} tiến trình người dùng đang chạy`,
            'go-next-symbolic',
            () => this._openSubView('apps', 'processes', () => this._loadProcesses())
        ));

        // Card 2: Startup apps
        this._pageBox.add_child(this._makeActionRow(
            'system-shutdown-symbolic',
            'Startup apps',
            `Khởi động: ${this._status?.boot_time_text ?? '--'} • ${this._status?.startup_apps_count ?? 0} đang bật`,
            'go-next-symbolic',
            () => this._openSubView('apps', 'startup', () => this._loadStartupApps())
        ));

        // Card 3: Heavy apps (Manage apps equivalent)
        this._pageBox.add_child(this._makeActionRow(
            'package-x-generic-symbolic',
            'Ứng dụng nặng (Heavy apps)',
            'Top gói Pacman, Flatpak & thư mục app nặng nhất',
            'go-next-symbolic',
            () => this._openSubView('apps', 'heavy-apps', () => this._loadHeavyApps())
        ));

        // Card 4: Orphaned packages
        this._pageBox.add_child(this._makeActionRow(
            'user-trash-symbolic',
            'Gói mồ côi (Orphans)',
            'Quét gói thừa không còn phụ thuộc (pacman -Qdtq)',
            'go-next-symbolic',
            () => this._openSubView('apps', 'orphans', () => this._loadOrphans())
        ));
    }

    /* ==================== TAB 4: HEALTH / PROTECTION ==================== */
    _renderHealthTab() {
        this._pageBox.add_child(new St.Label({
            style_class: 'archsweep-page-title',
            text: 'System Health',
        }));

        const mem = this._status?.memory;
        const ramCard = new St.BoxLayout({
            style_class: 'archsweep-card',
            x_expand: true,
            ...getBoxLayoutParams(true),
        });
        this._pageBox.add_child(ramCard);

        const ramTop = new St.BoxLayout({ x_expand: true, ...getBoxLayoutParams(false) });
        ramTop.add_child(new St.Label({
            style_class: 'archsweep-card-title',
            text: 'RAM & Swap / ZRAM',
            x_expand: true,
        }));
        ramTop.add_child(new St.Label({
            style_class: 'archsweep-accent-text',
            text: mem ? `${Math.round(mem.ram_percent)}% RAM` : '--',
        }));
        ramCard.add_child(ramTop);

        const ramBar = new HorizontalBar('archsweep-hbar-track', 'archsweep-hbar-fill', HBAR_WIDTH);
        if (mem) {
            const pct = Math.round(mem.ram_percent);
            const thr = this._settings.get_int('ram-warning-threshold');
            ramBar.setRatio(pct / 100, pct >= 93 ? 'archsweep-bar-critical' : (pct >= thr ? 'archsweep-bar-warning' : null));
        }
        ramCard.add_child(ramBar);

        ramCard.add_child(makeEllipsizedLabel({
            style_class: 'archsweep-card-subtitle',
            text: mem
                ? `Available: ${formatKiB(mem.available_kb)} • Cache: ${formatKiB(mem.buffers_cache_kb)}`
                : 'Đang đọc /proc/meminfo...',
        }));

        const swapBar = new HorizontalBar('archsweep-hbar-track', 'archsweep-hbar-fill', HBAR_WIDTH);
        swapBar.setRatio(mem ? mem.swap_percent / 100 : 0);
        ramCard.add_child(swapBar);

        ramCard.add_child(makeEllipsizedLabel({
            style_class: 'archsweep-card-subtitle',
            text: mem?.zram
                ? `Swap (ZRAM ${mem.zram.algorithm}): ${formatKiB(mem.swap_used_kb)} / ${formatKiB(mem.swap_total_kb)} (${mem.zram.compression_ratio.toFixed(1)}x)`
                : (mem ? `Swap: ${formatKiB(mem.swap_used_kb)} / ${formatKiB(mem.swap_total_kb)}` : ''),
        }));

        const memBtns = new St.BoxLayout({ style_class: 'archsweep-tiles-row', x_expand: true, ...getBoxLayoutParams(false) });
        const dropBtn = new St.Button({
            style_class: 'button archsweep-secondary-btn',
            label: 'Xả Cache RAM',
            x_expand: true,
            can_focus: true,
            reactive: !this._busy,
        });
        dropBtn.connect('clicked', () => this._runDropCache());
        memBtns.add_child(dropBtn);

        const flushBtn = new St.Button({
            style_class: 'button archsweep-secondary-btn',
            label: 'Safe Swap Flush',
            x_expand: true,
            can_focus: true,
            reactive: !this._busy && Boolean(mem?.can_safe_swap_flush),
            opacity: mem?.can_safe_swap_flush ? 255 : 120,
        });
        flushBtn.connect('clicked', () => this._runFlushSwap());
        memBtns.add_child(flushBtn);
        ramCard.add_child(memBtns);

        this._pageBox.add_child(this._makeActionRow(
            'dialog-warning-symbolic',
            'Systemd Failed Units',
            'Kiểm tra các service system & user đang bị lỗi',
            'go-next-symbolic',
            () => this._openSubView('health', 'failed-units', () => this._loadFailedUnits())
        ));

        this._pageBox.add_child(this._makeActionRow(
            'folder-open-symbolic',
            'Broken Symlinks ($HOME)',
            'Quét và dọn symlink hỏng trong thư mục người dùng',
            'go-next-symbolic',
            () => this._openSubView('health', 'symlinks', () => this._loadSymlinks())
        ));

        this._pageBox.add_child(this._makeActionRow(
            'document-open-recent-symbolic',
            'Nhật ký Audit (History)',
            'Xem lịch sử dọn rác & tối ưu gần đây',
            'go-next-symbolic',
            () => this._openSubView('health', 'history', () => this._loadHistory())
        ));
    }

    _makeActionRow(iconName, title, subtitle, trailingIcon, onClick) {
        const row = new St.BoxLayout({
            style_class: 'archsweep-card-header',
            x_expand: true,
            ...getBoxLayoutParams(false),
        });
        row.add_child(new St.Icon({
            style_class: 'archsweep-card-icon',
            icon_name: iconName,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const textCol = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            ...getBoxLayoutParams(true),
        });
        textCol.add_child(makeEllipsizedLabel({
            style_class: 'archsweep-card-title',
            text: title,
        }));
        textCol.add_child(makeEllipsizedLabel({
            style_class: 'archsweep-card-subtitle',
            text: subtitle,
        }));
        row.add_child(textCol);

        row.add_child(new St.Icon({
            style_class: 'archsweep-chevron',
            icon_name: trailingIcon,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const btn = new St.Button({
            style_class: 'archsweep-row-btn',
            x_expand: true,
            can_focus: true,
            child: row,
        });
        btn.connect('clicked', onClick);
        return btn;
    }

    /* ==================== DRILL-DOWN SUB-VIEWS ==================== */
    _addSubHeader(title, actionLabel = null, onAction = null) {
        const hdr = new St.BoxLayout({
            style_class: 'archsweep-sub-header',
            x_expand: true,
            ...getBoxLayoutParams(false),
        });

        const backBtn = new St.Button({
            style_class: 'button archsweep-icon-btn',
            can_focus: true,
            child: new St.Icon({ icon_name: 'go-previous-symbolic' }),
        });
        backBtn.connect('clicked', () => {
            this._subView = null;
            this._renderPage();
        });
        hdr.add_child(backBtn);

        hdr.add_child(makeEllipsizedLabel({
            style_class: 'archsweep-card-title',
            text: title,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        if (actionLabel && onAction) {
            const actBtn = new St.Button({
                style_class: 'archsweep-compact-primary-btn',
                label: actionLabel,
                can_focus: true,
                reactive: !this._busy,
            });
            actBtn.connect('clicked', onAction);
            hdr.add_child(actBtn);
        }

        this._pageBox.add_child(hdr);
    }

    _renderSubView() {
        switch (this._subView) {
        case 'deep-clean':
            this._renderDeepCleanView();
            break;
        case 'builds':
            this._renderBuildsView();
            break;
        case 'large-files':
            this._renderLargeFilesView();
            break;
        case 'processes':
            this._renderProcessesView();
            break;
        case 'startup':
            this._renderStartupView();
            break;
        case 'heavy-apps':
            this._renderHeavyAppsView();
            break;
        case 'orphans':
            this._renderOrphansView();
            break;
        case 'failed-units':
            this._renderFailedUnitsView();
            break;
        case 'symlinks':
            this._renderSymlinksView();
            break;
        case 'history':
            this._renderHistoryView();
            break;
        }
    }

    _renderDeepCleanView() {
        this._addSubHeader('Deep Cleanup', 'Quick Clean', () => this._runQuickClean());

        if (!this._scanReport) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Đang quét các mục rác hệ thống (Dry-Run)...',
            }));
            return;
        }

        this._pageBox.add_child(new St.Label({
            style_class: 'archsweep-card-subtitle',
            text: `Tổng: ${formatBytes(this._scanReport.total_reclaimable_bytes)} • An toàn: ${formatBytes(this._scanReport.safe_reclaimable_bytes)}`,
        }));

        for (const cat of this._scanReport.categories) {
            const card = new St.BoxLayout({
                style_class: 'archsweep-list-card',
                x_expand: true,
                ...getBoxLayoutParams(true),
            });
            const top = new St.BoxLayout({ x_expand: true, ...getBoxLayoutParams(false) });
            top.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-title',
                text: cat.name,
                x_expand: true,
            }));
            top.add_child(new St.Label({
                style_class: 'archsweep-size-label',
                text: formatBytes(cat.size_bytes),
            }));
            card.add_child(top);

            card.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-path',
                text: cat.note || cat.description,
            }));
            this._pageBox.add_child(card);
        }
    }

    _renderBuildsView() {
        this._addSubHeader('File biên dịch (Rust, C...)', 'Quét lại', () => this._loadBuilds());

        if (!this._buildsReport) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Đang quét target/, build/, CMakeFiles, *.o, node_modules...',
            }));
            return;
        }

        const items = this._buildsReport.items || [];
        this._pageBox.add_child(new St.Label({
            style_class: 'archsweep-card-subtitle',
            text: items.length > 0
                ? `Tìm thấy ${items.length} mục • Tổng ${formatBytes(this._buildsReport.total_bytes)}`
                : 'Không phát hiện thư mục biên dịch nặng nào.',
        }));

        for (const item of items) {
            const card = new St.BoxLayout({
                style_class: 'archsweep-list-card',
                x_expand: true,
                ...getBoxLayoutParams(true),
            });

            const top = new St.BoxLayout({
                style_class: 'archsweep-card-header',
                x_expand: true,
                ...getBoxLayoutParams(false),
            });
            top.add_child(new St.Label({
                style_class: item.caution ? 'archsweep-badge archsweep-badge-warn' : 'archsweep-badge archsweep-badge-accent',
                text: item.ecosystem,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            top.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-title',
                text: `${item.project_name} (${item.kind})`,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            top.add_child(new St.Label({
                style_class: 'archsweep-size-label',
                text: formatBytes(item.size_bytes),
                y_align: Clutter.ActorAlign.CENTER,
            }));
            card.add_child(top);

            const bottom = new St.BoxLayout({
                style_class: 'archsweep-card-header',
                x_expand: true,
                ...getBoxLayoutParams(false),
            });
            bottom.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-path',
                text: shortenPath(item.path),
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const delBtn = new St.Button({
                style_class: 'archsweep-danger-btn',
                label: 'Xóa',
                can_focus: true,
                reactive: !this._busy,
            });
            delBtn.connect('clicked', () => this._cleanBuildArtifact(item.path));
            bottom.add_child(delBtn);
            card.add_child(bottom);

            this._pageBox.add_child(card);
        }
    }

    _renderLargeFilesView() {
        this._addSubHeader('File nặng (>= 50 MiB)', 'Quét lại', () => this._loadLargeFiles());

        if (!this._largeFilesReport) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Đang quét các file nặng trong $HOME...',
            }));
            return;
        }

        const items = this._largeFilesReport.items || [];
        this._pageBox.add_child(new St.Label({
            style_class: 'archsweep-card-subtitle',
            text: items.length > 0
                ? `Hiển thị ${items.length} file nặng nhất (Tổng ${formatBytes(this._largeFilesReport.total_bytes)})`
                : 'Không có file nào >= 50 MiB.',
        }));

        for (const f of items) {
            const card = new St.BoxLayout({
                style_class: 'archsweep-list-card',
                x_expand: true,
                ...getBoxLayoutParams(true),
            });

            const top = new St.BoxLayout({
                style_class: 'archsweep-card-header',
                x_expand: true,
                ...getBoxLayoutParams(false),
            });
            top.add_child(new St.Label({
                style_class: 'archsweep-badge',
                text: f.category,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            top.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-title',
                text: f.file_name,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            top.add_child(new St.Label({
                style_class: 'archsweep-size-label',
                text: formatBytes(f.size_bytes),
                y_align: Clutter.ActorAlign.CENTER,
            }));
            card.add_child(top);

            const bottom = new St.BoxLayout({
                style_class: 'archsweep-card-header',
                x_expand: true,
                ...getBoxLayoutParams(false),
            });
            bottom.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-path',
                text: shortenPath(f.parent_dir),
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));

            const openBtn = new St.Button({
                style_class: 'button archsweep-secondary-btn',
                label: 'Mở',
                can_focus: true,
            });
            openBtn.connect('clicked', () => this._openFolder(f.parent_dir));
            bottom.add_child(openBtn);

            const trashBtn = new St.Button({
                style_class: 'archsweep-danger-btn',
                label: 'Trash',
                can_focus: true,
                reactive: !this._busy,
            });
            trashBtn.connect('clicked', () => this._trashLargeFile(f.path));
            bottom.add_child(trashBtn);

            card.add_child(bottom);
            this._pageBox.add_child(card);
        }
    }

    _renderProcessesView() {
        this._addSubHeader('Process management', 'Làm mới', () => this._loadProcesses());

        if (!this._processes) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Đang đọc Top tiến trình từ /proc...',
            }));
            return;
        }

        for (const p of this._processes) {
            const card = new St.BoxLayout({
                style_class: 'archsweep-list-card',
                x_expand: true,
                ...getBoxLayoutParams(false),
            });

            const col = new St.BoxLayout({ x_expand: true, ...getBoxLayoutParams(true) });
            const titleRow = new St.BoxLayout({ style_class: 'archsweep-card-header', ...getBoxLayoutParams(false) });
            titleRow.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-title',
                text: p.name,
            }));
            if (p.protected) {
                titleRow.add_child(new St.Label({
                    style_class: 'archsweep-badge archsweep-badge-warn',
                    text: 'Khóa',
                }));
            }
            col.add_child(titleRow);
            col.add_child(new St.Label({
                style_class: 'archsweep-item-path',
                text: `PID ${p.pid} • ${formatKiB(p.rss_kb)}`,
            }));
            card.add_child(col);

            const endBtn = new St.Button({
                style_class: 'archsweep-danger-btn',
                label: 'End',
                y_align: Clutter.ActorAlign.CENTER,
                can_focus: true,
                reactive: !this._busy && !p.protected,
                opacity: p.protected ? 90 : 255,
            });
            endBtn.connect('clicked', () => this._killProcess(p.pid));
            card.add_child(endBtn);

            this._pageBox.add_child(card);
        }
    }

    _renderStartupView() {
        this._addSubHeader('Startup apps', 'Làm mới', () => this._loadStartupApps());

        if (!this._startupApps) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Đang đọc ~/.config/autostart...',
            }));
            return;
        }

        if (this._startupApps.length === 0) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Không có ứng dụng khởi động nào trong ~/.config/autostart.',
            }));
            return;
        }

        for (const app of this._startupApps) {
            const card = new St.BoxLayout({
                style_class: 'archsweep-list-card',
                x_expand: true,
                ...getBoxLayoutParams(false),
            });

            const col = new St.BoxLayout({ x_expand: true, ...getBoxLayoutParams(true) });
            col.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-title',
                text: app.name,
            }));
            col.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-path',
                text: app.file_name,
            }));
            card.add_child(col);

            const toggleBtn = new St.Button({
                style_class: app.enabled ? 'archsweep-compact-primary-btn' : 'button archsweep-secondary-btn',
                label: app.enabled ? 'Đang bật' : 'Đã tắt',
                y_align: Clutter.ActorAlign.CENTER,
                can_focus: true,
                reactive: !this._busy,
            });
            toggleBtn.connect('clicked', () => this._toggleAutostart(app.file_name, !app.enabled));
            card.add_child(toggleBtn);

            this._pageBox.add_child(card);
        }
    }

    _renderHeavyAppsView() {
        this._addSubHeader('Ứng dụng nặng', 'Quét lại', () => this._loadHeavyApps());

        if (!this._heavyAppsReport) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Đang quét Pacman, Flatpak & thư mục ứng dụng nặng...',
            }));
            return;
        }

        for (const app of this._heavyAppsReport.items || []) {
            const card = new St.BoxLayout({
                style_class: 'archsweep-list-card',
                x_expand: true,
                ...getBoxLayoutParams(true),
            });

            const top = new St.BoxLayout({
                style_class: 'archsweep-card-header',
                x_expand: true,
                ...getBoxLayoutParams(false),
            });
            top.add_child(new St.Label({
                style_class: app.source === 'User App'
                    ? 'archsweep-badge archsweep-badge-warn'
                    : 'archsweep-badge archsweep-badge-accent',
                text: app.source,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            top.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-title',
                text: app.name,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            top.add_child(new St.Label({
                style_class: 'archsweep-size-label',
                text: formatBytes(app.size_bytes),
                y_align: Clutter.ActorAlign.CENTER,
            }));
            card.add_child(top);

            const bottom = new St.BoxLayout({
                style_class: 'archsweep-card-header',
                x_expand: true,
                ...getBoxLayoutParams(false),
            });
            bottom.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-path',
                text: app.description || shortenPath(app.location),
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            if (app.source === 'User App' && app.location.startsWith('/')) {
                const openBtn = new St.Button({
                    style_class: 'button archsweep-secondary-btn',
                    label: 'Mở',
                    can_focus: true,
                });
                openBtn.connect('clicked', () => this._openFolder(app.location));
                bottom.add_child(openBtn);
            }
            card.add_child(bottom);
            this._pageBox.add_child(card);
        }
    }

    _renderOrphansView() {
        this._addSubHeader('Gói mồ côi (Orphans)', 'Mở GUI', () => {
            this.menu.close();
            this._launchGui();
        });

        if (!this._orphansReport) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Đang chạy pacman -Qdtq...',
            }));
            return;
        }

        if (this._orphansReport.snapshot_tool) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-status-banner',
                text: `Khuyến nghị tạo snapshot (${this._orphansReport.snapshot_tool.tool}) trước khi gỡ gói mồ côi trong ArchSweep GUI.`,
            }));
        }

        const pkgs = this._orphansReport.packages || [];
        if (pkgs.length === 0) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Không có gói mồ côi nào.',
            }));
            return;
        }

        for (const p of pkgs) {
            const card = new St.BoxLayout({
                style_class: 'archsweep-list-card',
                x_expand: true,
                ...getBoxLayoutParams(true),
            });
            const top = new St.BoxLayout({ x_expand: true, ...getBoxLayoutParams(false) });
            top.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-title',
                text: `${p.name} ${p.version}`,
                x_expand: true,
            }));
            top.add_child(new St.Label({
                style_class: 'archsweep-size-label',
                text: formatBytes(p.installed_size_bytes),
            }));
            card.add_child(top);
            card.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-path',
                text: p.description,
            }));
            this._pageBox.add_child(card);
        }
    }

    _renderFailedUnitsView() {
        this._addSubHeader('Systemd Failed Units', 'Làm mới', () => this._loadFailedUnits());

        if (!this._failedUnits) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Đang kiểm tra systemctl --failed...',
            }));
            return;
        }

        if (this._failedUnits.length === 0) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Tất cả systemd service đều hoạt động tốt.',
            }));
            return;
        }

        for (const u of this._failedUnits) {
            const card = new St.BoxLayout({
                style_class: 'archsweep-list-card',
                x_expand: true,
                ...getBoxLayoutParams(true),
            });
            card.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-title',
                text: `[${u.scope}] ${u.unit}`,
            }));
            card.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-path',
                text: u.description || `${u.active}/${u.sub}`,
            }));
            this._pageBox.add_child(card);
        }
    }

    _renderSymlinksView() {
        const hasLinks = Array.isArray(this._symlinks) && this._symlinks.length > 0;
        this._addSubHeader(
            'Broken Symlinks',
            hasLinks ? 'Dọn tất cả' : 'Quét lại',
            () => (hasLinks ? this._cleanSymlinks() : this._loadSymlinks())
        );

        if (!this._symlinks) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Đang quét symlink hỏng trong $HOME...',
            }));
            return;
        }

        if (this._symlinks.length === 0) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Không phát hiện symlink hỏng nào trong $HOME.',
            }));
            return;
        }

        for (const l of this._symlinks) {
            const card = new St.BoxLayout({
                style_class: 'archsweep-list-card',
                x_expand: true,
                ...getBoxLayoutParams(true),
            });
            card.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-title',
                text: shortenPath(l.path),
            }));
            card.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-path',
                text: `→ ${l.target}`,
            }));
            this._pageBox.add_child(card);
        }
    }

    _renderHistoryView() {
        this._addSubHeader('Nhật ký Audit', 'Làm mới', () => this._loadHistory());

        if (!this._history) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Đang tải history.log...',
            }));
            return;
        }

        if (this._history.length === 0) {
            this._pageBox.add_child(new St.Label({
                style_class: 'archsweep-card-subtitle',
                text: 'Chưa có lịch sử hoạt động nào.',
            }));
            return;
        }

        for (const h of this._history) {
            const card = new St.BoxLayout({
                style_class: 'archsweep-list-card',
                x_expand: true,
                ...getBoxLayoutParams(true),
            });
            const top = new St.BoxLayout({ x_expand: true, ...getBoxLayoutParams(false) });
            top.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-title',
                text: `${h.action} • ${h.items}`,
                x_expand: true,
            }));
            if (h.freed_bytes > 0) {
                top.add_child(new St.Label({
                    style_class: 'archsweep-size-label',
                    text: formatBytes(h.freed_bytes),
                }));
            }
            card.add_child(top);
            card.add_child(makeEllipsizedLabel({
                style_class: 'archsweep-item-path',
                text: `${h.timestamp} — ${h.details}`,
            }));
            this._pageBox.add_child(card);
        }
    }

    /* ==================== SETTINGS & ASYNC SUBPROCESS ENGINE ==================== */
    _bindSettings() {
        this._settings.connectObject(
            'changed::refresh-interval', () => this._restartTimer(),
            'changed::show-icon', () => this._syncPanelVisibility(),
            'changed::show-ram', () => this._syncPanelVisibility(),
            'changed::show-swap', () => this._syncPanelVisibility(),
            'changed::ram-warning-threshold', () => this._renderPanelIndicator(),
            'changed::junk-warning-mb', () => this._renderPanelIndicator(),
            this
        );
        this._syncPanelVisibility();
    }

    _syncPanelVisibility() {
        const showIcon = this._settings.get_boolean('show-icon');
        const showRam = this._settings.get_boolean('show-ram');
        const showSwap = this._settings.get_boolean('show-swap');

        this._panelIcon.visible = showIcon || (!showRam && !showSwap);
        this._ramPanelLabel.visible = showRam;
        this._swapPanelLabel.visible = showSwap;
    }

    _restartTimer() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        const interval = Math.max(1, this._settings.get_int('refresh-interval'));
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, interval, () => {
            this._pollStatus();
            return GLib.SOURCE_CONTINUE;
        });
    }

    async _execCliJson(args) {
        const bin = resolveArchSweepBinary();
        if (!bin)
            throw new Error('Không tìm thấy binary `archsweep` trong PATH hoặc ~/.local/bin');

        const proc = new Gio.Subprocess({
            argv: [bin, ...args],
            flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
        });
        proc.init(this._cancellable);

        const [stdout, stderr] = await new Promise((resolve, reject) => {
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                try {
                    const [_ok, out, err] = p.communicate_utf8_finish(res);
                    resolve([out ?? '', err ?? '']);
                } catch (e) {
                    reject(e);
                }
            });
        });

        const ok = proc.get_successful();
        let parsed = null;
        if (stdout.trim()) {
            try {
                parsed = JSON.parse(stdout);
            } catch (_e) {
                parsed = null;
            }
        }
        return { ok, parsed, stderr: stderr.trim() };
    }

    _renderPanelIndicator() {
        const mem = this._status?.memory;
        if (!mem)
            return;

        const ramPct = Math.round(mem.ram_percent);
        const swapPct = Math.round(mem.swap_percent);
        const ramThreshold = this._settings.get_int('ram-warning-threshold');
        const junkThresholdBytes = this._settings.get_int('junk-warning-mb') * 1024 * 1024;

        this._ramPanelLabel.text = `${ramPct}%`;
        this._swapPanelLabel.text = mem.swap_total_kb > 0 ? `S:${swapPct}%` : '';

        this._ramPanelLabel.remove_style_class_name('archsweep-high-usage');
        this._ramPanelLabel.remove_style_class_name('archsweep-critical-usage');
        if (ramPct >= 93)
            this._ramPanelLabel.add_style_class_name('archsweep-critical-usage');
        else if (ramPct >= ramThreshold)
            this._ramPanelLabel.add_style_class_name('archsweep-high-usage');

        const safeJunk = this._status?.last_scan?.safe_reclaimable_bytes ?? 0;
        const junkWarn = Boolean(this._status?.last_scan && safeJunk >= junkThresholdBytes);
        this._alertDot.visible = ramPct >= ramThreshold || junkWarn;
    }

    async _pollStatus() {
        if (this._polling)
            return;
        this._polling = true;
        try {
            const res = await this._execCliJson(['status', '--json']);
            if (res.ok && res.parsed && res.parsed.memory) {
                this._status = res.parsed;
                this._renderPanelIndicator();
                if (this.menu.isOpen && !this._subView)
                    this._renderPage();
            }
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBanner(e.message);
        } finally {
            this._polling = false;
        }
    }

    async _backgroundSafeScan() {
        try {
            const res = await this._execCliJson(['scan', '--safe', '--json']);
            if (res.ok && res.parsed) {
                this._lastScanEpoch = Math.floor(Date.now() / 1000);
                await this._pollStatus();
            }
        } catch (_e) {
            // Silent background refresh
        }
    }

    _refreshCurrentView() {
        this._pollStatus();
        if (!this._subView) {
            this._backgroundSafeScan();
            return;
        }
        switch (this._subView) {
        case 'deep-clean': this._loadFullScan(); break;
        case 'builds': this._loadBuilds(); break;
        case 'large-files': this._loadLargeFiles(); break;
        case 'processes': this._loadProcesses(); break;
        case 'startup': this._loadStartupApps(); break;
        case 'heavy-apps': this._loadHeavyApps(); break;
        case 'orphans': this._loadOrphans(); break;
        case 'failed-units': this._loadFailedUnits(); break;
        case 'symlinks': this._loadSymlinks(); break;
        case 'history': this._loadHistory(); break;
        }
    }

    async _runBoost() {
        if (this._busy)
            return;
        this._setBusy(true, 'Đang chạy System Boost...');
        this._renderPage();
        try {
            const res = await this._execCliJson(['boost', '--json']);
            const msg = res.parsed?.message || res.stderr || 'Đã hoàn tất Boost';
            this._setBusy(false, msg);
            Main.notify('ArchSweep — System Boost', msg);
            await this._pollStatus();
            this._renderPage();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                this._setBusy(false, e.message);
                this._renderPage();
            }
        }
    }

    async _runQuickClean() {
        if (this._busy)
            return;
        this._setBusy(true, 'Đang chạy Quick Clean (An toàn)...');
        try {
            const res = await this._execCliJson(['clean', '--safe', '--json']);
            const msg = res.parsed?.message || res.stderr || 'Hoàn tất Quick Clean';
            this._setBusy(false, msg);
            Main.notify('ArchSweep — Deep Cleanup', msg);
            await this._loadFullScan();
            await this._pollStatus();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _runDropCache() {
        if (this._busy)
            return;
        this._setBusy(true, 'Đang xả Page/Dentry/Inode Cache...');
        try {
            const res = await this._execCliJson(['mem', 'drop-cache', '--json']);
            const msg = res.parsed?.message || res.stderr || 'Đã xả cache RAM';
            this._setBusy(false, msg);
            Main.notify('ArchSweep — RAM', msg);
            await this._pollStatus();
            this._renderPage();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _runFlushSwap() {
        if (this._busy)
            return;
        this._setBusy(true, 'Đang làm mới Swap an toàn...');
        try {
            const res = await this._execCliJson(['mem', 'flush-swap', '--json']);
            const msg = res.parsed?.message || res.stderr || 'Đã làm mới Swap';
            this._setBusy(false, msg);
            Main.notify('ArchSweep — Swap', msg);
            await this._pollStatus();
            this._renderPage();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _loadFullScan() {
        this._setBusy(true, 'Đang quét Dry-Run toàn bộ danh mục...');
        try {
            const res = await this._execCliJson(['scan', '--json']);
            if (res.ok && res.parsed) {
                this._scanReport = res.parsed;
                this._lastScanEpoch = Math.floor(Date.now() / 1000);
            }
            this._setBusy(false);
            this._renderPage();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _loadBuilds() {
        this._setBusy(true, 'Đang quét file biên dịch Rust, C/C++, Node, Python...');
        try {
            const res = await this._execCliJson(['analyze', 'builds', '--json']);
            if (res.ok && res.parsed)
                this._buildsReport = res.parsed;
            this._setBusy(false);
            await this._pollStatus();
            this._renderPage();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _cleanBuildArtifact(path) {
        if (this._busy)
            return;
        this._setBusy(true, `Đang xóa ${shortenPath(path)}...`);
        try {
            const res = await this._execCliJson(['analyze', 'clean-build', path, '--json']);
            const msg = res.parsed?.message || res.stderr || 'Đã xóa thư mục biên dịch';
            Main.notify('ArchSweep — Build Artifacts', msg);
            this._setBusy(false, msg);
            await this._loadBuilds();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _loadLargeFiles() {
        this._setBusy(true, 'Đang quét file nặng (>= 50 MiB)...');
        try {
            const res = await this._execCliJson(['analyze', 'large-files', '--min-mb', '50', '--limit', '25', '--json']);
            if (res.ok && res.parsed)
                this._largeFilesReport = res.parsed;
            this._setBusy(false);
            await this._pollStatus();
            this._renderPage();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _trashLargeFile(path) {
        if (this._busy)
            return;
        this._setBusy(true, `Đang chuyển vào Thùng rác...`);
        try {
            const res = await this._execCliJson(['analyze', 'trash-file', path, '--json']);
            const msg = res.parsed?.message || res.stderr || 'Đã chuyển vào Thùng rác';
            Main.notify('ArchSweep — Large Files', msg);
            this._setBusy(false, msg);
            await this._loadLargeFiles();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _loadHeavyApps() {
        this._setBusy(true, 'Đang xếp hạng ứng dụng nặng (Pacman, Flatpak, User Apps)...');
        try {
            const res = await this._execCliJson(['analyze', 'heavy-apps', '--limit', '25', '--json']);
            if (res.ok && res.parsed)
                this._heavyAppsReport = res.parsed;
            this._setBusy(false);
            this._renderPage();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _loadProcesses() {
        this._setBusy(true, 'Đang đọc Top tiến trình RAM...');
        try {
            const res = await this._execCliJson(['mem', 'top', '--limit', '12', '--json']);
            if (res.ok && Array.isArray(res.parsed))
                this._processes = res.parsed;
            this._setBusy(false);
            this._renderPage();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _killProcess(pid) {
        if (this._busy)
            return;
        this._setBusy(true, `Đang gửi SIGTERM tới PID ${pid}...`);
        try {
            const res = await this._execCliJson(['mem', 'kill', String(pid), '--json']);
            const msg = res.parsed?.message || res.stderr || `Đã dừng PID ${pid}`;
            this._setBusy(false, msg);
            await this._loadProcesses();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _loadStartupApps() {
        this._setBusy(true, 'Đang tải danh sách Startup...');
        try {
            const res = await this._execCliJson(['health', 'autostart', '--json']);
            if (res.ok && Array.isArray(res.parsed))
                this._startupApps = res.parsed;
            this._setBusy(false);
            this._renderPage();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _toggleAutostart(fileName, enable) {
        if (this._busy)
            return;
        this._setBusy(true, 'Đang cập nhật Startup...');
        try {
            const state = enable ? 'enable' : 'disable';
            const res = await this._execCliJson(['health', 'autostart-toggle', fileName, state, '--json']);
            this._setBusy(false, res.parsed?.message || '');
            await this._loadStartupApps();
            await this._pollStatus();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _loadOrphans() {
        this._setBusy(true, 'Đang quét gói mồ côi...');
        try {
            const res = await this._execCliJson(['orphans', '--json']);
            if (res.ok && res.parsed)
                this._orphansReport = res.parsed;
            this._setBusy(false);
            this._renderPage();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _loadFailedUnits() {
        this._setBusy(true, 'Đang kiểm tra systemd failed units...');
        try {
            const res = await this._execCliJson(['health', 'failed-units', '--json']);
            if (res.ok && Array.isArray(res.parsed))
                this._failedUnits = res.parsed;
            this._setBusy(false);
            this._renderPage();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _loadSymlinks() {
        this._setBusy(true, 'Đang quét broken symlinks trong $HOME...');
        try {
            const res = await this._execCliJson(['health', 'symlinks', '--json']);
            if (res.ok && Array.isArray(res.parsed))
                this._symlinks = res.parsed;
            this._setBusy(false);
            this._renderPage();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _cleanSymlinks() {
        if (this._busy)
            return;
        this._setBusy(true, 'Đang dọn symlink hỏng...');
        try {
            const res = await this._execCliJson(['health', 'symlinks', '--clean', '--json']);
            const msg = res.parsed?.message || 'Đã dọn symlink hỏng';
            Main.notify('ArchSweep — Broken Symlinks', msg);
            this._setBusy(false, msg);
            await this._loadSymlinks();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    async _loadHistory() {
        this._setBusy(true, 'Đang tải lịch sử Audit...');
        try {
            const res = await this._execCliJson(['history', '--limit', '20', '--json']);
            if (res.ok && Array.isArray(res.parsed))
                this._history = res.parsed;
            this._setBusy(false);
            this._renderPage();
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                this._setBusy(false, e.message);
        }
    }

    _openFolder(dirPath) {
        try {
            const uri = GLib.filename_to_uri(dirPath, null);
            Gio.AppInfo.launch_default_for_uri(uri, null);
            this.menu.close();
        } catch (e) {
            this._setBanner(`Không mở được thư mục: ${e.message}`);
        }
    }

    _launchGui() {
        const bin = resolveArchSweepBinary();
        if (!bin) {
            Main.notify('ArchSweep', 'Không tìm thấy binary archsweep để mở giao diện.');
            return;
        }
        try {
            const proc = new Gio.Subprocess({
                argv: [bin],
                flags: Gio.SubprocessFlags.NONE,
            });
            proc.init(null);
        } catch (e) {
            Main.notify('ArchSweep', `Không thể mở GUI: ${e.message}`);
        }
    }

    destroy() {
        this._cancellable.cancel();
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        this._settings.disconnectObject(this);
        super.destroy();
    }
}

export default class ArchSweepExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._settings.connectObject(
            'changed::panel-position', () => this._recreateIndicator(),
            this
        );
        this._createIndicator();
    }

    _createIndicator() {
        const position = this._settings.get_string('panel-position') || 'right';
        this._indicator = new ArchSweepIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, position);
    }

    _recreateIndicator() {
        this._indicator?.destroy();
        this._indicator = null;
        this._createIndicator();
    }

    disable() {
        this._settings?.disconnectObject(this);
        this._settings = null;
        this._indicator?.destroy();
        this._indicator = null;
    }
}
