import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';

/*
 * DESIGN NOTES
 * ------------
 * Performance
 *  - Per animation frame only GPU transforms change. No relayout, no CSS
 *    re-render, no input-region updates.
 *  - The frame loop is tied to the compositor's frame clock and stops as soon
 *    as nothing moves. Nothing polls; bursts of events are coalesced.
 *  - Updates are incremental: starting an app only touches that one icon.
 *
 * Hover reliability
 *  - A transparent "sensor" actor covers exactly the area the dock treats as
 *    "hovered", so enter / leave / motion events arrive for the whole zone.
 *  - A cheap watchdog timer runs only while the dock is zoomed and the loop
 *    is idle. If an event is ever missed (menu grabs, drag and drop, ...) it
 *    notices the pointer has left and restarts the loop, so the dock can
 *    never stay stuck in its zoomed state.
 *  - The frame callback is exception-safe, so a single error can no longer
 *    leave a stale loop id that blocks all future animations.
 */

const ENGAGE_STIFFNESS = 430;
const ENGAGE_DAMPING_RATIO = 0.78;
const POINTER_SMOOTHING = 45;
const SEPARATOR_WIDTH = 14;
const SCROLL_COOLDOWN_US = 250000;
const VISIBILITY_DEBOUNCE_MS = 60;
const SETTINGS_DEBOUNCE_MS = 120;
const TRASH_DEBOUNCE_MS = 250;
const WATCHDOG_MS = 120;
const WAVE_CUTOFF_SIGMAS = 3.2;   // beyond this the zoom is < 0.5 % - skip the math
const DRAG_THRESHOLD = 8;         // px of movement before a press becomes a drag
const UNPIN_DISTANCE = 90;        // px above the dock where releasing unpins
const DRAG_LIFT = 1.12;           // scale of the icon being dragged
const STRUT_GAP = 6;              // breathing room between windows and the dock

// Start-up safety guard (see _guardBegin). Bumping BUILD_ID gives every new
// build a clean slate, so an old failure record can never block a new version.
const BUILD_ID = 'v7';
const GUARD_HEALTHY_MS = 30000;   // a session that runs this long counts as healthy
const STARTUP_SETTLE_MS = 1500;   // grace period after the shell finished starting

const PRESS_MASK = Clutter.ModifierType.BUTTON1_MASK |
    Clutter.ModifierType.BUTTON2_MASK |
    Clutter.ModifierType.BUTTON3_MASK;

// Settings that force the icons to be re-created / re-laid-out.
const FULL_REBUILD_KEYS = ['icon-size', 'magnification', 'indicator-style'];
const RELAYOUT_KEYS = [
    'icon-spacing', 'bottom-margin', 'spread',
    'show-apps-button', 'show-running-apps', 'show-trash',
];
const STYLE_KEYS = ['tint-color', 'glass-opacity', 'corner-radius', 'icon-size'];
const DASH_KEYS = ['replace-overview-dash', 'icon-size', 'bottom-margin'];

const CHROME_PARAMS = {
    affectsStruts: false,
    affectsInputRegion: true,
    trackFullscreen: false,  // we handle fullscreen ourselves
};
// Invisible actor that makes maximised windows stop above the dock.
const STRUT_PARAMS = {
    affectsStruts: true,
    affectsInputRegion: false,
    trackFullscreen: true,
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const stableSeq = w => w.get_stable_sequence();

// ----------------------------------------------------------------------
// Rounded-corner mask for the wallpaper blur (GLSL post-processing).
// Created lazily and defensively: if anything is unavailable the blur just
// falls back to a plain rectangle instead of breaking the extension.
// ----------------------------------------------------------------------

const MASK_DECLARATIONS = `
uniform vec2 lg_size;
uniform float lg_radius;
float lg_coverage(vec2 p) {
    vec2 half_size = lg_size * 0.5;
    vec2 q = abs(p - half_size) - (half_size - vec2(lg_radius));
    float d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - lg_radius;
    return clamp(0.5 - d, 0.0, 1.0);
}`;

const MASK_CODE = `
vec2 lg_p = cogl_tex_coord_in[0].xy * lg_size;
cogl_color_out *= lg_coverage(lg_p);`;

let CornerMaskClass = null;   // null = not tried yet, false = unavailable

function getCornerMaskClass() {
    if (CornerMaskClass !== null)
        return CornerMaskClass || null;
    try {
        if (!Shell.GLSLEffect)
            throw new Error('Shell.GLSLEffect is not available');
        CornerMaskClass = GObject.registerClass({
            GTypeName: 'LiquidGlassCornerMask',
        }, class LiquidGlassCornerMask extends Shell.GLSLEffect {
            constructor(params = {}) {
                super(params);
                this._w = 1;
                this._h = 1;
                this._r = 0;
            }

            setGeometry(w, h, r) {
                if (w === this._w && h === this._h && r === this._r)
                    return;
                this._w = w;
                this._h = h;
                this._r = r;
                this.queue_repaint();
            }

            vfunc_build_pipeline() {
                this.add_glsl_snippet(Shell.SnippetHook.FRAGMENT, MASK_DECLARATIONS, MASK_CODE, false);
            }

            vfunc_paint_target(node, paintContext) {
                this.set_uniform_float(this.get_uniform_location('lg_size'), 2, [this._w, this._h]);
                this.set_uniform_float(this.get_uniform_location('lg_radius'), 1, [this._r]);
                super.vfunc_paint_target(node, paintContext);
            }
        });
    } catch (e) {
        console.error(`[liquid-glass-dock] Rounded blur mask unavailable: ${e}`);
        CornerMaskClass = false;
    }
    return CornerMaskClass || null;
}

export class LiquidGlassDock {
    constructor(settings) {
        this._settings = settings;
        this._entries = [];
        this._signals = [];

        this._laterId = 0;
        this._laters = null;
        this._lastTime = 0;
        this._frameCb = null;
        this._poke = null;
        this._wdId = 0;
        this._wdPx = 0;
        this._wdPy = 0;

        this._rebuildId = 0;
        this._rebuildFull = false;
        this._settingsTimer = 0;
        this._pendingKeys = new Set();
        this._visTimerId = 0;
        this._trashTimerId = 0;
        this._unrevealId = 0;

        this._windowSigs = null;
        this._displayCreatedId = 0;

        this._expanded = false;
        this._hovering = false;
        this._hidden = false;
        this._revealed = false;
        this._inOverview = false;
        this._rootTracked = false;
        this._edgeTracked = false;
        this._strutTracked = false;
        this._animationsOn = true;

        this._engage = 0;
        this._engageVel = 0;
        this._spx = 0;
        this._curBgW = 0;
        this._bgSx = -1;
        this._glowTx = Infinity;
        this._protrusion = 0;
        this._rootX = 0;
        this._rootY = 0;
        this._curA = 0;
        this._curExtra = 0;

        this._press = null;
        this._capId = 0;
        this._drag = null;

        this._hoveredEntry = null;
        this._labelX = NaN;
        this._labelY = NaN;
        this._labelW = 0;
        this._labelH = 0;
        this._pendingBounce = null;
        this._menu = null;
        this._menuEntry = null;
        this._lastScroll = 0;

        this._blur = null;
        this._blurHost = null;
        this._blurClone = null;
        this._maskEffect = null;

        this._dashSaved = null;
        this._started = false;
        this._mode = 'normal';     // 'normal' | 'safe' | 'off' (see the start-up guard)
        this._safe = false;
        this._startupId = 0;
        this._startTimerId = 0;
        this._healthId = 0;
        this._tracker = null;

        this._trashFull = false;
        this._trashIcon = null;
        this._trashMonitor = null;
    }

    // ------------------------------------------------------------------
    // Lifecycle
    // ------------------------------------------------------------------

    // enable() itself does almost nothing: it consults the start-up guard and
    // then waits until the shell has finished starting, so this extension can
    // never interfere with the login animation (which keeps an input-blocking
    // pane over the desktop until it completes).
    enable() {
        this._mode = this._guardBegin();
        if (this._mode === 'off') {
            console.error('[liquid-glass-dock] Staying off: the last start attempts did not complete. ' +
                'Delete ~/.cache/liquid-glass-dock to try again.');
            return;
        }
        this._safe = this._mode === 'safe';
        if (this._safe) {
            console.error('[liquid-glass-dock] The previous start did not complete; starting in safe mode ' +
                '(no screen-space reservation, no Overview takeover, no blur).');
        }

        const lm = Main.layoutManager;
        if (lm._startingUp) {
            this._startupId = lm.connect('startup-complete', () => {
                lm.disconnect(this._startupId);
                this._startupId = 0;
                this._startTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, STARTUP_SETTLE_MS, () => {
                    this._startTimerId = 0;
                    this._startSafely();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } else {
            this._startSafely();
        }
    }

    _startSafely() {
        try {
            this._start();
            this._started = true;
            // A session that survives this long counts as healthy: forget the attempt.
            this._healthId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, GUARD_HEALTHY_MS, () => {
                this._healthId = 0;
                this._guardClear();
                return GLib.SOURCE_REMOVE;
            });
        } catch (e) {
            console.error(`[liquid-glass-dock] Start failed: ${e}`);
            this.destroy(true);   // tidy up, but keep the failure on record
        }
    }

    _start() {
        this._laters = global.compositor?.get_laters?.() ?? null;
        this._tracker = Shell.WindowTracker.get_default();
        this._readSettings();

        // Cached callbacks: no closures allocated on hot paths.
        this._frameCb = () => this._frame();
        this._poke = () => {
            if (!this._laterId)
                this._startLoop();
            return Clutter.EVENT_PROPAGATE;
        };

        const stSettings = St.Settings.get();
        this._animationsOn = stSettings.enable_animations;
        this._connect(stSettings, 'notify::enable-animations', () => {
            this._animationsOn = stSettings.enable_animations;
        });

        this._root = new St.Widget({name: 'liquid-glass-dock', reactive: false});

        // Transparent sensor: covers exactly the zone that counts as "hovered",
        // so enter / leave / motion events arrive for all of it.
        this._sensor = new St.Widget({reactive: true, track_hover: false});
        this._sensor.set_pivot_point(0.5, 0.5);
        this._bg = new St.Widget({style_class: 'lg-dock-bg', reactive: false});
        this._bg.set_pivot_point(0.5, 0.5);
        this._sheen = new St.Widget({style_class: 'lg-dock-sheen'});
        this._sheen.set_pivot_point(0.5, 0.5);
        this._glowActor = new St.Widget({style_class: 'lg-dock-glow', opacity: 0});

        this._root.add_child(this._sensor);
        this._root.add_child(this._bg);
        this._root.add_child(this._glowActor);
        this._root.add_child(this._sheen);
        this._hookPointer(this._sensor);

        // Drag an app from the app grid onto the dock to pin it.
        this._root._delegate = {
            handleDragOver: source =>
                this._appFromSource(source) ? DND.DragMotionResult.COPY_DROP : DND.DragMotionResult.NO_DROP,
            acceptDrop: source => {
                const app = this._appFromSource(source);
                if (!app)
                    return false;
                const favs = AppFavorites.getAppFavorites();
                if (!favs.isFavorite(app.get_id()))
                    favs.addFavorite(app.get_id());
                return true;
            },
        };

        this._label = new St.Label({style_class: 'lg-dock-label', visible: false, reactive: false});

        // Thin hot-edge at the bottom of the screen that reveals a hidden dock.
        this._edge = new St.Widget({reactive: true, track_hover: false});
        this._edge.connect('enter-event', () => {
            this._reveal();
            return Clutter.EVENT_PROPAGATE;
        });

        // Invisible actor that reserves screen space (struts).
        this._strut = new St.Widget({reactive: false});

        Main.layoutManager.addChrome(this._root, CHROME_PARAMS);
        this._rootTracked = true;
        Main.layoutManager.addChrome(this._edge, CHROME_PARAMS);
        this._edgeTracked = true;
        this._setEdgeActive(false);
        Main.layoutManager.addChrome(this._strut, STRUT_PARAMS);
        this._strutTracked = true;
        Main.layoutManager.uiGroup.add_child(this._label);

        this._menuManager = new PopupMenu.PopupMenuManager(this._root);

        this._connect(AppFavorites.getAppFavorites(), 'changed', () => this._queueRebuild());

        const appSystem = Shell.AppSystem.get_default();
        this._connect(appSystem, 'app-state-changed', (_s, app) => {
            if (app.state === Shell.AppState.STARTING)
                this._pendingBounce = app.get_id();
            this._queueRebuild();
        });
        this._connect(appSystem, 'installed-changed', () => this._queueRebuild(true));
        this._connect(St.TextureCache.get_default(), 'icon-theme-changed', () => this._queueRebuild(true));
        this._connect(this._tracker, 'notify::focus-app', () => this._updateIndicators());

        this._connect(Main.layoutManager, 'monitors-changed', () => {
            this._syncDash();
            this._applyBlur();
            this._allocate();
            this._updateVisibility();
        });
        this._connect(Main.overview, 'showing', () => {
            this._inOverview = true;
            this._syncLauncher();
            this._updateVisibility();
        });
        this._connect(Main.overview, 'hiding', () => {
            this._inOverview = false;
            this._syncLauncher();
            this._updateVisibility();
        });
        // Fully closed again: no shell animation can be running on the dash now.
        this._connect(Main.overview, 'hidden', () => this._parkDash());
        const showAppsBtn = Main.overview.dash?.showAppsButton;
        if (showAppsBtn)
            this._connect(showAppsBtn, 'notify::checked', () => this._syncLauncher());

        this._connect(global.display, 'in-fullscreen-changed', () => this._queueVisibility());
        this._connect(global.display, 'restacked', () => this._queueSmart());
        this._connect(global.display, 'notify::focus-window', () => this._queueSmart());
        this._connect(global.display, 'window-demands-attention', (_d, w) => this._onAttention(w));
        this._connect(global.display, 'window-marked-urgent', (_d, w) => this._onAttention(w));
        this._connect(global.workspace_manager, 'active-workspace-changed', () => this._queueSmart());
        this._connect(this._settings, 'changed', (_s, key) => this._onSettingChanged(key));

        this._applyStyle();
        this._initTrash();
        this._inOverview = Main.overview.visible;
        this._rebuild({full: true});
        this._applyBlur();
        this._syncDash();
        this._syncStrut();
        this._syncWindowWatch();
        this._updateVisibility();
    }

    destroy(keepGuard = false) {
        if (this._startupId) {
            Main.layoutManager.disconnect(this._startupId);
            this._startupId = 0;
        }
        for (const id of ['_startTimerId', '_healthId']) {
            if (this[id]) {
                GLib.source_remove(this[id]);
                this[id] = 0;
            }
        }
        // Never built (disabled before the shell finished starting, or safety guard said no).
        if (!this._started && !this._root) {
            if (!keepGuard && this._mode !== 'off')
                this._guardClear();
            return;
        }
        this._started = false;

        // Close any open menu first: closing it re-arms the loop / watchdog,
        // which the cleanup below then removes.
        this._closeMenu();
        this._stopLoop();
        this._endPress(0, 0, false);
        this._restoreDash();
        this._unwatchWindows();

        for (const id of ['_rebuildId', '_settingsTimer', '_visTimerId', '_trashTimerId', '_unrevealId', '_wdId']) {
            if (this[id]) {
                GLib.source_remove(this[id]);
                this[id] = 0;
            }
        }

        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];

        if (this._trashMonitor) {
            this._trashMonitor.cancel();
            this._trashMonitor = null;
        }

        this._menuManager = null;
        this._removeBlur();

        for (const e of this._entries)
            e.destroyed = true;
        this._entries = [];

        if (this._root) {
            this._root.remove_all_transitions();
            Main.layoutManager.removeChrome(this._root);
            this._root.destroy();
            this._root = null;
        }
        for (const name of ['_edge', '_strut']) {
            if (this[name]) {
                Main.layoutManager.removeChrome(this[name]);
                this[name].destroy();
                this[name] = null;
            }
        }
        this._label?.destroy();
        this._label = null;
        this._tracker = null;
        this._frameCb = null;
        this._poke = null;

        if (!keepGuard)
            this._guardClear();   // a clean disable is not a failed start
    }

    // ------------------------------------------------------------------
    // Start-up safety guard
    //
    // A small record in ~/.cache notes that a start is in progress and is
    // deleted once the session has stayed healthy for GUARD_HEALTHY_MS. If it
    // is still there at the next start, the previous session did not make it:
    // the first time we start in safe mode (the risky features switched off),
    // the second time we stay off until the record is deleted by hand. This
    // way a bad build can lock you out at most once.
    // ------------------------------------------------------------------

    _guardPath() {
        return GLib.build_filenamev([GLib.get_user_cache_dir(), 'liquid-glass-dock', 'start-attempts']);
    }

    _guardBegin() {
        try {
            const path = this._guardPath();
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);

            let failed = 0;
            if (GLib.file_test(path, GLib.FileTest.EXISTS)) {
                const [ok, bytes] = GLib.file_get_contents(path);
                const m = ok ? /^(\S+):(\d+)\s*$/.exec(new TextDecoder().decode(bytes)) : null;
                if (m && m[1] === BUILD_ID)
                    failed = parseInt(m[2], 10);
            }
            GLib.file_set_contents(path, new TextEncoder().encode(`${BUILD_ID}:${failed + 1}`));
            return failed === 0 ? 'normal' : failed === 1 ? 'safe' : 'off';
        } catch (e) {
            console.error(`[liquid-glass-dock] Start-up guard unavailable: ${e}`);
            return 'normal';
        }
    }

    _guardClear() {
        try {
            GLib.unlink(this._guardPath());
        } catch (_e) {
            // nothing to delete
        }
    }

    _connect(obj, name, cb) {
        this._signals.push([obj, obj.connect(name, cb)]);
    }

    // ------------------------------------------------------------------
    // Settings / styling
    // ------------------------------------------------------------------

    _readSettings() {
        const s = this._settings;
        this._base = s.get_int('icon-size');
        this._mag = Math.max(1, s.get_double('magnification'));
        this._sigma = s.get_int('spread');
        this._margin = s.get_int('bottom-margin');
        this._opacity = s.get_int('glass-opacity') / 100;
        this._blurMode = this._safe ? 'off' : s.get_string('blur-mode');
        this._reserve = s.get_boolean('reserve-space');
        this._dragUnpin = s.get_boolean('drag-to-unpin');
        this._showRunning = s.get_boolean('show-running-apps');
        this._showApps = s.get_boolean('show-apps-button');
        this._showTrash = s.get_boolean('show-trash');
        this._visibility = s.get_string('visibility');
        this._hideInFullscreen = s.get_boolean('hide-in-fullscreen');
        this._replaceDash = !this._safe && s.get_boolean('replace-overview-dash');
        this._showLabels = s.get_boolean('show-labels');
        this._bounceOn = s.get_boolean('bounce-on-launch');
        this._indicator = s.get_string('indicator-style');
        this._hideDelay = s.get_int('hide-delay');
        this._speed = clamp(s.get_int('animation-speed'), 25, 300) / 100;
        this._gap = s.get_int('icon-spacing');
        this._tint = this._parseTint(s.get_string('tint-color'));

        const b = this._base;
        this._padX = Math.round(b * 0.28);
        this._padTop = Math.round(b * 0.2);
        this._padBottom = Math.round(b * 0.3);
        this._bgH = b + this._padTop + this._padBottom;
        this._radius = Math.min(
            Math.round(b * s.get_int('corner-radius') / 100),
            Math.floor(this._bgH / 2));
        this._iconMax = Math.ceil(b * this._mag);
        this._extraH = Math.ceil(b * (this._mag - 1)) + 16;
        // Horizontal room the dock may grow into while magnified (per side).
        this._allow = Math.ceil(
            ((this._mag - 1) * this._sigma * 2.507 * (b / (b + this._gap))) / 2) + 14;

        // Pre-computed constants for the per-frame wave.
        this._invTwoSigSq = 1 / (2 * this._sigma * this._sigma);
        this._waveCut2 = (WAVE_CUTOFF_SIGMAS * this._sigma) ** 2;

        if (this._indicator === 'pill') {
            this._dotW = 16;
            this._dotH = 3;
        } else {
            this._dotW = 4;
            this._dotH = 4;
        }
    }

    _parseTint(str) {
        const m = /(\d+)\D+(\d+)\D+(\d+)/.exec(str ?? '');
        if (!m)
            return [255, 255, 255];
        return [clamp(+m[1], 0, 255), clamp(+m[2], 0, 255), clamp(+m[3], 0, 255)];
    }

    _applyStyle() {
        const a = this._opacity;
        const f = v => clamp(v, 0, 1).toFixed(3);
        const r = this._radius;
        const [tr, tg, tb] = this._tint;

        this._bg.set_style(
            `border-radius: ${r}px;` +
            `background-gradient-start: rgba(${tr},${tg},${tb},${f(a * 1.5)});` +
            `background-gradient-end: rgba(${tr},${tg},${tb},${f(a * 0.55)});`);

        this._sheen.set_style(
            `border-radius: ${Math.max(0, r - 1)}px ${Math.max(0, r - 1)}px 0 0;` +
            `background-gradient-start: rgba(255,255,255,${f(a * 0.8 + 0.05)});`);

        this._glowActor.set_size(Math.round(this._base * 2.6), this._bgH - 2);
    }

    // ------------------------------------------------------------------
    // Blur
    //   off        no blur
    //   wallpaper  a blurred copy of the wallpaper behind the glass, masked to
    //              the dock's rounded corners. Exact whenever the dock sits
    //              over the desktop (e.g. with "Reserve screen space").
    //   behind     blurs whatever is behind the dock, including windows, but
    //              GNOME can only do that as a rectangle.
    // ------------------------------------------------------------------

    _removeBlur() {
        if (this._blur) {
            try {
                this._bg.remove_effect(this._blur);
            } catch (_e) {
                // actor already gone
            }
            this._blur = null;
        }
        if (this._blurHost) {
            this._blurHost.destroy();
            this._blurHost = null;
            this._blurClone = null;
            this._maskEffect = null;
        }
    }

    _makeBlurEffect(mode) {
        const effect = new Shell.BlurEffect({mode, brightness: 1.0});
        // GNOME 47+ uses `sigma`, GNOME 45/46 use `radius`.
        if ('sigma' in effect)
            effect.sigma = 30;
        else
            effect.radius = 60;
        return effect;
    }

    _applyBlur() {
        if (!this._root)
            return;
        this._removeBlur();
        try {
            if (this._blurMode === 'behind') {
                this._blur = this._makeBlurEffect(Shell.BlurMode.BACKGROUND);
                this._bg.add_effect_with_name('lg-blur', this._blur);
            } else if (this._blurMode === 'wallpaper') {
                this._buildWallpaperBlur();
            }
        } catch (e) {
            console.error(`[liquid-glass-dock] Blur unavailable: ${e}`);
            this._removeBlur();
        }
    }

    _buildWallpaperBlur() {
        const mon = Main.layoutManager.primaryMonitor;
        const manager = Main.layoutManager._bgManagers?.[Main.layoutManager.primaryIndex];
        const source = manager?.backgroundActor;
        if (!mon || !source) {
            console.error('[liquid-glass-dock] Wallpaper actor not found; blur skipped');
            return;
        }

        const host = new St.Widget({clip_to_allocation: true, reactive: false});
        host.set_pivot_point(0.5, 0.5);
        const clone = new Clutter.Clone({source});
        host.add_child(clone);

        // The first effect added is the outermost one: the corner mask is
        // applied to the already-blurred result.
        const Mask = getCornerMaskClass();
        if (Mask) {
            this._maskEffect = new Mask();
            host.add_effect_with_name('lg-mask', this._maskEffect);
        }
        host.add_effect_with_name('lg-blur', this._makeBlurEffect(Shell.BlurMode.ACTOR));

        this._root.insert_child_below(host, this._bg);
        this._blurHost = host;
        this._blurClone = clone;
        this._bgSx = -1;
        this._layoutBlurHost();
        this._applyGlassScale();
    }

    // Keeps the wallpaper copy aligned with the real wallpaper behind it.
    _layoutBlurHost() {
        const host = this._blurHost;
        const mon = Main.layoutManager.primaryMonitor;
        if (!host || !mon)
            return;
        host.set_position(this._curA, this._curExtra);
        host.set_size(this._restBgW, this._bgH);
        this._blurClone.set_position(
            mon.x - (this._rootX + this._curA),
            mon.y - (this._rootY + this._curExtra));
        this._maskEffect?.setGeometry(this._restBgW, this._bgH, this._radius);
    }

    // GSettings emits one 'changed' per key; spinning a value in the prefs
    // window emits dozens. Collect them and apply once per short window.
    _onSettingChanged(key) {
        this._pendingKeys.add(key);
        if (this._settingsTimer)
            return;
        this._settingsTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTINGS_DEBOUNCE_MS, () => {
            this._settingsTimer = 0;
            const keys = this._pendingKeys;
            this._pendingKeys = new Set();
            this._applySettings(keys);
            return GLib.SOURCE_REMOVE;
        });
    }

    _applySettings(keys) {
        if (!this._root)
            return;
        const has = list => list.some(k => keys.has(k));

        this._readSettings();

        if (has(STYLE_KEYS)) {
            this._applyStyle();
            this._layoutBlurHost();
        }
        if (keys.has('blur-mode'))
            this._applyBlur();

        if (has(FULL_REBUILD_KEYS))
            this._rebuild({full: true});
        else if (has(RELAYOUT_KEYS))
            this._rebuild({relayout: true});

        if (has(DASH_KEYS))
            this._syncDash();
        if (keys.has('visibility'))
            this._syncWindowWatch();

        this._syncStrut();
        this._updateVisibility();
    }

    // ------------------------------------------------------------------
    // Overview: replace GNOME's dash with this dock
    // ------------------------------------------------------------------

    // The original dash stays in the layout as an invisible spacer, so the
    // Overview reserves exactly the room our dock needs, but it must not be
    // visible or clickable.
    //
    // IMPORTANT: the shell animates the dash's opacity and translation (for
    // instance while it starts up). Writing to a property that is being
    // animated cancels that animation, and its completion callback then never
    // runs - during login that left the shell's input blocker in place and
    // froze the pointer. So the primary mechanism uses only things the shell
    // never touches: a fixed height and a 1x1 clip placed *outside* the actor,
    // which means nothing of the dash can be painted or hit-tested. Opacity
    // and position are only adjusted while the Overview is fully closed.
    _syncDash() {
        const dash = Main.overview.dash;
        if (!dash || this._safe)
            return;
        if (!this._replaceDash) {
            this._restoreDash();
            return;
        }

        if (!this._dashSaved) {
            // If an earlier instance left the dash parked, don't "save" that.
            const parked = dash.opacity === 0 && dash.translation_y > 500;
            this._dashSaved = parked
                ? {opacity: 255, ty: 0}
                : {opacity: dash.opacity, ty: dash.translation_y};
        }

        dash.set_height(this._bgH + this._margin + 10);
        dash.set_clip(-2, -2, 1, 1);
        this._parkDash();
    }

    // Extra insurance, applied only while no Overview animation can be running.
    _parkDash() {
        const dash = Main.overview.dash;
        if (!dash || !this._dashSaved || !this._replaceDash || Main.overview.visible)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        dash.translation_y = mon ? mon.height + 200 : 3000;
        dash.opacity = 0;
    }

    _restoreDash() {
        const dash = Main.overview.dash;
        if (!dash || !this._dashSaved)
            return;
        dash.set_height(-1);
        dash.remove_clip();
        dash.translation_y = this._dashSaved.ty;
        dash.opacity = this._dashSaved.opacity;
        this._dashSaved = null;
    }

    _syncLauncher() {
        const btn = Main.overview.dash?.showAppsButton;
        const entry = this._entries.find(e => e.kind === 'launcher');
        if (!entry || !btn)
            return;
        if (Main.overview.visible && btn.checked)
            entry.actor.add_style_pseudo_class('checked');
        else
            entry.actor.remove_style_pseudo_class('checked');
    }

    _appFromSource(source) {
        if (!source)
            return null;
        if (source instanceof Shell.App)
            return source;
        if (source.app instanceof Shell.App)
            return source.app;
        if (source.id && typeof source.id === 'string')
            return Shell.AppSystem.get_default().lookup_app(source.id);
        return null;
    }

    // ------------------------------------------------------------------
    // Reserve screen space: maximised windows stop above the dock
    // ------------------------------------------------------------------

    // Only meaningful while the dock is always visible; hiding docks float.
    _syncStrut() {
        if (!this._strut)
            return;
        const want = !this._safe && this._reserve && this._visibility === 'always';
        if (want && !this._strutTracked) {
            this._strut.show();
            Main.layoutManager.trackChrome(this._strut, STRUT_PARAMS);
            this._strutTracked = true;
        } else if (!want && this._strutTracked) {
            Main.layoutManager.untrackChrome(this._strut);
            this._strutTracked = false;
            this._strut.hide();
        }
    }

    // ------------------------------------------------------------------
    // Trash (Cutefish-style: lives at the end of the dock)
    // ------------------------------------------------------------------

    _initTrash() {
        try {
            const file = Gio.File.new_for_uri('trash:///');
            this._trashMonitor = file.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._trashMonitor.connect('changed', () => this._queueTrashQuery());
        } catch (e) {
            console.error(`[liquid-glass-dock] Trash monitor unavailable: ${e}`);
        }
        this._queryTrash();
    }

    // Emptying the trash fires one event per file - coalesce them.
    _queueTrashQuery() {
        if (this._trashTimerId)
            return;
        this._trashTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TRASH_DEBOUNCE_MS, () => {
            this._trashTimerId = 0;
            this._queryTrash();
            return GLib.SOURCE_REMOVE;
        });
    }

    _queryTrash() {
        const file = Gio.File.new_for_uri('trash:///');
        file.query_info_async('trash::item-count', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, null, (f, res) => {
                try {
                    const info = f.query_info_finish(res);
                    const full = info.get_attribute_uint32('trash::item-count') > 0;
                    if (full !== this._trashFull) {
                        this._trashFull = full;
                        if (this._root && this._trashIcon)
                            this._trashIcon.icon_name = full ? 'user-trash-full' : 'user-trash';
                    }
                } catch (_e) {
                    // trash not available
                }
            });
    }

    // ------------------------------------------------------------------
    // Building the items (incremental)
    // ------------------------------------------------------------------

    _queueRebuild(full = false) {
        this._rebuildFull = this._rebuildFull || full;
        if (this._rebuildId)
            return;
        this._rebuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._rebuildId = 0;
            const f = this._rebuildFull;
            this._rebuildFull = false;
            this._rebuild({full: f});
            return GLib.SOURCE_REMOVE;
        });
    }

    // What the dock should contain, in order:
    // [Launcher] | pinned | running | [Trash]   (Cutefish-style)
    _buildSpecs() {
        const favorites = AppFavorites.getAppFavorites().getFavorites();
        const favIds = new Set(favorites.map(a => a.get_id()));

        let running = [];
        if (this._showRunning) {
            const seq = app => {
                const w = app.get_windows();
                return w.length ? Math.min(...w.map(stableSeq)) : 0;
            };
            running = Shell.AppSystem.get_default().get_running()
                .filter(a => !favIds.has(a.get_id()))
                .sort((a, b) => seq(a) - seq(b));
        }

        const groups = [];
        if (this._showApps)
            groups.push([{key: 'launcher', kind: 'launcher'}]);
        if (favorites.length)
            groups.push(favorites.map(app => ({key: app.get_id(), kind: 'app', app, pinned: true})));
        if (running.length)
            groups.push(running.map(app => ({key: app.get_id(), kind: 'app', app, pinned: false})));
        if (this._showTrash)
            groups.push([{key: 'trash', kind: 'trash'}]);

        const specs = [];
        groups.forEach((g, i) => {
            if (i > 0)
                specs.push({key: `sep-${i}`, kind: 'sep'});
            specs.push(...g);
        });
        return specs;
    }

    // full:     throw everything away and re-create (sizes changed)
    // relayout: same items, but positions must be recomputed
    // default:  reconcile - only create / destroy what actually changed
    _rebuild({full = false, relayout = false} = {}) {
        if (!this._root)
            return;

        if (full) {
            this._endPress(0, 0, false);
            this._closeMenu();
            for (const e of this._entries)
                this._destroyEntry(e);
            this._entries = [];
            this._hoveredEntry = null;
            this._label.hide();
        }

        const old = new Map(this._entries.map(e => [e.key, e]));
        const next = [];
        for (const spec of this._buildSpecs()) {
            let entry = old.get(spec.key);
            if (entry)
                old.delete(spec.key);
            else
                entry = this._createEntry(spec);
            if (spec.app)
                entry.app = spec.app;
            entry.pinned = !!spec.pinned;
            next.push(entry);
        }
        for (const gone of old.values())
            this._destroyEntry(gone);

        const unchanged = next.length === this._entries.length &&
            next.every((e, i) => e === this._entries[i]);
        this._entries = next;

        if (!unchanged || relayout || full) {
            this._computeRest();
            this._allocate();
            if (!this._drag)
                this._applyTransforms(this._monitorCenterX());
        }

        this._updateIndicators();
        this._syncLauncher();

        if (this._pendingBounce) {
            const e = this._entries.find(x => x.key === this._pendingBounce);
            this._pendingBounce = null;
            if (e && this._bounceOn)
                this._bounce(e);
        }
        this._updateVisibility();
    }

    _createEntry(spec) {
        switch (spec.kind) {
        case 'launcher': return this._createLauncher();
        case 'trash': return this._createTrash();
        case 'sep': return this._createSeparator(spec.key);
        default: return this._createApp(spec.app);
        }
    }

    _destroyEntry(e) {
        e.destroyed = true;
        if (this._drag?.entry === e)
            this._endPress(0, 0, false);
        if (this._menuEntry === e)
            this._closeMenu();
        if (this._hoveredEntry === e) {
            this._hoveredEntry = null;
            this._label.hide();
        }
        if (e.kind === 'trash')
            this._trashIcon = null;
        e.actor.destroy();
        e.dot?.destroy();
    }

    _newEntry(props) {
        return {
            key: '', kind: 'app', app: null, actor: null, dot: null, pinned: false,
            label: '', restW: this._base, restOffset: 0, curRel: 0, w: this._base,
            scale: 1, magnify: true, destroyed: false, tx: Infinity, sc: -1, lockUntil: 0,
            onClick: null,
            ...props,
        };
    }

    _hookPointer(actor) {
        actor.connect('enter-event', this._poke);
        actor.connect('motion-event', this._poke);
        actor.connect('leave-event', this._poke);
    }

    // Icons use plain reactive actors with our own press / release handling
    // (St.Button decides what a "click" is from hover state, which we don't
    // track for performance, and it can't be dragged cleanly anyway).
    _makeItem(child, ref) {
        const actor = new St.Bin({
            style_class: 'lg-dock-item',
            child,
            reactive: true,
            can_focus: false,
            track_hover: false,
            width: this._iconMax,
            height: this._iconMax,
        });
        // Scale around the bottom-centre, so icons "grow upwards".
        actor.set_pivot_point(0.5, 1.0);
        actor.connect('button-press-event', (_a, event) => this._onPress(ref.entry, event));
        this._hookPointer(actor);
        this._root.add_child(actor);
        return actor;
    }

    _createApp(app) {
        const icon = app.create_icon_texture(this._iconMax);
        const ref = {entry: null};
        const actor = this._makeItem(icon, ref);

        const dot = new St.Widget({
            style_class: 'lg-dock-dot',
            width: this._dotW,
            height: this._dotH,
            visible: false,
        });
        this._root.add_child(dot);

        const entry = this._newEntry({
            key: app.get_id(), kind: 'app', app, actor, dot, label: app.get_name(),
        });
        ref.entry = entry;
        entry.onClick = btn => this._onAppClicked(entry, btn);

        // Scroll over an icon to cycle through that app's windows.
        actor.connect('scroll-event', (_a, event) => this._onAppScroll(entry, event));
        return entry;
    }

    _createLauncher() {
        const icon = new St.Icon({
            icon_name: 'view-app-grid-symbolic',
            icon_size: Math.round(this._iconMax * 0.5),
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const ref = {entry: null};
        const actor = this._makeItem(icon, ref);
        actor.add_style_class_name('lg-dock-apps-button');
        actor.set_style(`border-radius: ${Math.round(this._iconMax * 0.26)}px;`);

        const entry = this._newEntry({key: 'launcher', kind: 'launcher', actor, label: 'Show Applications'});
        ref.entry = entry;
        entry.onClick = btn => {
            if (btn !== 1)
                return;
            const showApps = Main.overview.dash?.showAppsButton;
            if (Main.overview.visible && showApps?.checked)
                Main.overview.hide();
            else
                Main.overview.showApps();
        };
        return entry;
    }

    _createTrash() {
        const icon = new St.Icon({
            icon_name: this._trashFull ? 'user-trash-full' : 'user-trash',
            icon_size: this._iconMax,
        });
        const ref = {entry: null};
        const actor = this._makeItem(icon, ref);
        this._trashIcon = icon;

        const entry = this._newEntry({key: 'trash', kind: 'trash', actor, label: 'Trash'});
        ref.entry = entry;
        entry.onClick = btn => {
            if (btn !== 1)
                return;
            try {
                if (Main.overview.visible)
                    Main.overview.hide();
                Gio.AppInfo.launch_default_for_uri('trash:///', global.create_app_launch_context(0, -1));
            } catch (e) {
                console.error(`[liquid-glass-dock] Cannot open trash: ${e}`);
            }
        };
        return entry;
    }

    _createSeparator(key) {
        const actor = new St.Widget({
            style_class: 'lg-dock-sep',
            width: 2,
            height: Math.round(this._base * 0.68),
        });
        this._root.add_child(actor);
        return this._newEntry({key, kind: 'sep', actor, restW: SEPARATOR_WIDTH, magnify: false});
    }

    // Running dot / pill: visible for running apps, brighter for the focused one.
    _updateIndicators() {
        if (!this._tracker)
            return;
        const focus = this._tracker.focus_app;
        const focusId = focus ? focus.get_id() : null;
        for (const e of this._entries) {
            if (!e.dot)
                continue;
            const running = e.app.state !== Shell.AppState.STOPPED;
            e.dot.visible = running && this._indicator !== 'none' && this._drag?.entry !== e;
            e.dot.opacity = focusId === e.key ? 255 : 140;
        }
    }

    // ------------------------------------------------------------------
    // Press / click / drag
    // ------------------------------------------------------------------

    _onPress(entry, event) {
        if (!entry || this._press)
            return Clutter.EVENT_STOP;
        const btn = event.get_button();
        if (btn < 1 || btn > 3)
            return Clutter.EVENT_PROPAGATE;

        const [x, y] = event.get_coords();
        this._press = {entry, btn, x, y};
        // From now on we watch the whole stage, so we also see the release
        // when the pointer has moved away from the icon.
        this._capId = global.stage.connect('captured-event', (_s, ev) => this._onCaptured(ev));
        return Clutter.EVENT_STOP;
    }

    _onCaptured(ev) {
        const p = this._press;
        if (!p)
            return Clutter.EVENT_PROPAGATE;

        switch (ev.type()) {
        case Clutter.EventType.MOTION: {
            const [x, y] = ev.get_coords();
            // A release we never saw (focus change, grab elsewhere): clean up.
            if (!(ev.get_state() & PRESS_MASK)) {
                this._endPress(x, y, false);
                return Clutter.EVENT_PROPAGATE;
            }
            if (!this._drag && p.btn === 1 && p.entry.pinned && !this._hidden && !this._safe &&
                Math.hypot(x - p.x, y - p.y) > DRAG_THRESHOLD)
                this._beginDrag(p.entry);
            if (this._drag) {
                this._startLoop();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }
        case Clutter.EventType.BUTTON_RELEASE: {
            if (ev.get_button() !== p.btn)
                return Clutter.EVENT_PROPAGATE;
            const [x, y] = ev.get_coords();
            this._endPress(x, y, true);
            return Clutter.EVENT_STOP;
        }
        case Clutter.EventType.KEY_PRESS:
            if (this._drag && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this._endPress(0, 0, false);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        default:
            return Clutter.EVENT_PROPAGATE;
        }
    }

    // Ends a press. `commit` = the button was really released (so a click or
    // a drop should happen); otherwise everything is just cancelled.
    _endPress(x, y, commit) {
        const p = this._press;
        this._press = null;
        if (this._capId) {
            global.stage.disconnect(this._capId);
            this._capId = 0;
        }
        if (this._drag) {
            this._finishDrag(commit);
            return;
        }
        if (!p || !commit || p.entry.destroyed)
            return;
        if (this._pointOnEntry(p.entry, x, y))
            p.entry.onClick?.(p.btn);
    }

    _pointOnEntry(entry, x, y) {
        const [ax, ay] = entry.actor.get_transformed_position();
        const [aw, ah] = entry.actor.get_transformed_size();
        return x >= ax && x <= ax + aw && y >= ay && y <= ay + ah;
    }

    _beginDrag(entry) {
        this._closeMenu();
        this._cancelUnreveal();
        this._hoveredEntry = null;
        this._label.hide();
        this._drag = {
            entry,
            at: this._entries.indexOf(entry),
            slot: this._entries.filter(e => e.pinned).indexOf(entry),
            remove: false,
        };
        this._setExpanded(true);
        this._root.set_child_above_sibling(entry.actor, null);
        if (entry.dot)
            entry.dot.visible = false;
        this._startLoop();
    }

    // Works out where the dragged icon would land, as a virtual ordering
    // with a `null` placeholder where the dragged icon would be dropped.
    _computeDragOrder(drag, rel) {
        const others = this._entries.filter(e => e !== drag.entry);
        const pinned = others.filter(e => e.pinned);

        let slot = 0;
        for (const e of pinned) {
            if (rel > e.restOffset)
                slot++;
        }

        let at;
        if (!pinned.length)
            at = this._entries.indexOf(drag.entry);
        else if (slot < pinned.length)
            at = others.indexOf(pinned[slot]);
        else
            at = others.indexOf(pinned[pinned.length - 1]) + 1;

        const order = others.slice();
        order.splice(at, 0, null);
        return {order, slot, at};
    }

    // Per-frame layout while dragging. Neighbours glide aside, the dragged
    // icon follows the pointer.
    _applyDragTransforms(mon, monCx, px, py, dt) {
        const d = this._drag;
        const drag = d.entry;
        const {order, slot, at} = this._computeDragOrder(d, px - monCx);
        d.slot = slot;
        d.at = at;

        const bottom = mon.y + mon.height - this._margin;
        d.remove = this._dragUnpin && py < bottom - this._bgH - UNPIN_DISTANCE;

        const a = 1 - Math.exp(-dt * 24);
        const k = this._base / this._iconMax;

        let x = -this._restTotal / 2;
        for (const item of order) {
            const w = item ? item.restW : drag.restW;
            const cx = x + w / 2;
            x += w + this._gap;
            if (!item)
                continue;

            item.curRel = cx;
            const target = cx - item.restOffset;
            const cur = item.tx === Infinity ? 0 : item.tx;
            const v = Math.abs(target - cur) < 0.05 ? target : cur + (target - cur) * a;
            if (item.tx === Infinity || Math.abs(v - item.tx) > 0.01) {
                item.actor.translation_x = v;
                if (item.dot)
                    item.dot.translation_x = v;
                item.tx = v;
            }
            if (item.magnify) {
                const s = item.scale + (1 - item.scale) * a;
                item.scale = Math.abs(1 - s) < 0.001 ? 1 : s;
                const sc = item.scale * k;
                if (Math.abs(sc - item.sc) > 1e-4) {
                    item.actor.set_scale(sc, sc);
                    item.sc = sc;
                }
            }
        }

        // The dragged icon: lifted, centred on the pointer.
        const lifted = DRAG_LIFT * k;
        const iconBottom = this._rootY + this._curExtra + this._padTop + this._base;
        drag.actor.translation_x = (px - monCx) - drag.restOffset;
        drag.actor.translation_y = py - iconBottom + (DRAG_LIFT * this._base) / 2;
        drag.tx = drag.actor.translation_x;
        drag.actor.set_scale(lifted, lifted);
        drag.sc = lifted;
        const op = d.remove ? 120 : 255;
        if (drag.actor.opacity !== op)
            drag.actor.opacity = op;

        this._curBgW += (this._restBgW - this._curBgW) * a;
        this._applyGlassScale();
        this._applyGlow(monCx);
    }

    _resetEntryTransform(e) {
        e.actor.remove_all_transitions();
        e.actor.translation_y = 0;
        e.actor.opacity = 255;
        e.tx = Infinity;
        e.sc = -1;
        e.lockUntil = 0;
    }

    _finishDrag(commit) {
        const d = this._drag;
        this._drag = null;
        const e = d.entry;

        if (!commit || e.destroyed) {
            if (!e.destroyed)
                this._resetEntryTransform(e);
            this._updateIndicators();
            this._startLoop();
            return;
        }

        const favs = AppFavorites.getAppFavorites();

        // Dropped well above the dock: unpin.
        if (d.remove) {
            this._resetEntryTransform(e);
            favs.removeFavorite(e.key);
            this._updateIndicators();
            this._startLoop();
            return;
        }

        // Reorder locally first, so the layout is final immediately and the
        // asynchronous rebuild that follows finds nothing left to change.
        const from = this._entries.filter(x => x.pinned).indexOf(e);
        this._entries = this._entries.filter(x => x !== e);
        this._entries.splice(d.at, 0, e);

        const monCx = this._monitorCenterX();
        const [px] = global.get_pointer();
        this._computeRest();
        this._allocate();
        e.lockUntil = GLib.get_monotonic_time() + 260000;
        this._applyTransforms(monCx);

        // Glide the dragged icon from the pointer into its slot.
        const k = this._base / this._iconMax;
        const finalTx = e.curRel - e.restOffset;
        e.actor.translation_x = (px - monCx) - e.restOffset;
        e.actor.ease({
            translation_x: finalTx,
            translation_y: 0,
            scale_x: k,
            scale_y: k,
            duration: Math.round(180 / this._speed),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                e.tx = finalTx;
                e.sc = k;
                e.lockUntil = 0;
            },
        });
        e.tx = finalTx;
        e.sc = k;

        if (d.slot !== from)
            favs.moveFavoriteToPos(e.key, d.slot);

        this._updateIndicators();
        this._startLoop();
    }

    // ------------------------------------------------------------------
    // Actions
    // ------------------------------------------------------------------

    _onAppClicked(entry, mouseButton) {
        const app = entry.app;
        if (mouseButton === 3) {
            this._openMenu(entry);
            return;
        }
        if (mouseButton === 2) {
            app.open_new_window(-1);
            if (Main.overview.visible)
                Main.overview.hide();
            return;
        }

        if (app.state === Shell.AppState.RUNNING) {
            const wins = app.get_windows();
            if (wins.length === 1 && wins[0].has_focus() && !Main.overview.visible)
                wins[0].minimize();
            else
                app.activate();
        } else {
            app.activate();
            if (this._bounceOn)
                this._bounce(entry);
        }
        if (Main.overview.visible)
            Main.overview.hide();
    }

    _onAppScroll(entry, event) {
        const dir = event.get_scroll_direction();
        if (dir !== Clutter.ScrollDirection.UP && dir !== Clutter.ScrollDirection.DOWN)
            return Clutter.EVENT_PROPAGATE;

        const wins = entry.app.get_windows().sort((a, b) => stableSeq(a) - stableSeq(b));
        if (wins.length < 2)
            return Clutter.EVENT_PROPAGATE;

        const now = GLib.get_monotonic_time();
        if (now - this._lastScroll < SCROLL_COOLDOWN_US)
            return Clutter.EVENT_STOP;
        this._lastScroll = now;

        let idx = wins.findIndex(w => w.has_focus());
        if (idx < 0)
            idx = 0;
        const step = dir === Clutter.ScrollDirection.UP ? -1 : 1;
        Main.activateWindow(wins[(idx + step + wins.length) % wins.length]);
        return Clutter.EVENT_STOP;
    }

    _onAttention(window) {
        if (!this._root || !window || !this._animationsOn)
            return;
        const app = this._tracker?.get_window_app(window);
        if (!app || window.has_focus())
            return;
        const entry = this._entries.find(e => e.key === app.get_id());
        if (entry)
            this._bounce(entry, 0, 3, false);
    }

    _bounce(entry, count = 0, max = 8, untilRunning = true) {
        if (!this._animationsOn || entry.destroyed || count >= max || this._drag?.entry === entry)
            return;
        if (untilRunning && entry.app.state === Shell.AppState.RUNNING)
            return;

        const h = Math.round(this._base * 0.45);
        entry.actor.ease({
            translation_y: -h,
            duration: Math.round(240 / this._speed),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (entry.destroyed)
                    return;
                entry.actor.ease({
                    translation_y: 0,
                    duration: Math.round(320 / this._speed),
                    mode: Clutter.AnimationMode.EASE_OUT_BOUNCE,
                    onComplete: () => this._bounce(entry, count + 1, max, untilRunning),
                });
            },
        });
    }

    _openMenu(entry) {
        this._closeMenu();
        const app = entry.app;
        const id = app.get_id();
        const favs = AppFavorites.getAppFavorites();

        const menu = new PopupMenu.PopupMenu(entry.actor, 0.5, St.Side.BOTTOM);
        Main.uiGroup.add_child(menu.actor);
        menu.actor.hide();
        this._menuManager.addMenu(menu);

        const sep = () => menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const trim = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

        // Open windows
        const wins = app.get_windows().sort((a, b) => stableSeq(a) - stableSeq(b));
        if (wins.length) {
            wins.forEach(w => menu.addAction(
                trim(w.get_title() || app.get_name(), 48),
                () => Main.activateWindow(w)));
            sep();
        }

        // Desktop-file actions ("New Private Window", ...)
        const info = app.get_app_info();
        let hasActions = false;
        if (info) {
            for (const action of info.list_actions()) {
                hasActions = true;
                menu.addAction(info.get_action_name(action),
                    () => app.launch_action(action, global.get_current_time(), -1));
            }
        }
        if (app.can_open_new_window()) {
            hasActions = true;
            menu.addAction('New Window', () => app.open_new_window(-1));
        }
        if (hasActions)
            sep();

        if (favs.isFavorite(id))
            menu.addAction('Remove from Dock', () => favs.removeFavorite(id));
        else
            menu.addAction('Pin to Dock', () => favs.addFavorite(id));

        if (app.state === Shell.AppState.RUNNING)
            menu.addAction('Quit', () => app.request_quit());

        menu.connect('open-state-changed', (_m, open) => {
            if (!open) {
                GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    if (this._menu === menu) {
                        this._closeMenu();
                        this._updateVisibility();
                    }
                    return GLib.SOURCE_REMOVE;
                });
            }
        });

        this._menu = menu;
        this._menuEntry = entry;
        this._hoveredEntry = null;
        this._label.hide();
        menu.open();
    }

    _closeMenu() {
        if (!this._menu)
            return;
        const m = this._menu;
        this._menu = null;
        this._menuEntry = null;
        m.destroy();
        // While the menu held the pointer we received no events: re-check
        // where the pointer is, so the dock can't stay zoomed.
        this._startLoop();
        this._startWatchdog();
    }

    // ------------------------------------------------------------------
    // Geometry
    // ------------------------------------------------------------------

    _monitorCenterX() {
        const mon = Main.layoutManager.primaryMonitor;
        return mon ? mon.x + mon.width / 2 : 0;
    }

    // Resting positions (no magnification), relative to the horizontal
    // centre of the dock. The wave is computed against these stable
    // positions, so the dock never feeds back on itself.
    _computeRest() {
        let x = 0;
        for (const e of this._entries) {
            e.restOffset = x + e.restW / 2;
            x += e.restW + this._gap;
        }
        const total = Math.max(0, x - this._gap);
        for (const e of this._entries)
            e.restOffset -= total / 2;

        this._restTotal = total;
        this._restBgW = Math.round(total + this._padX * 2);
        this._gapsTotal = Math.max(0, this._entries.length - 1) * this._gap;
        this._curBgW = this._restBgW;
    }

    // Sets *allocations* (position / size). Only called when the layout
    // actually changes - never per animation frame.
    _allocate() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon || !this._root)
            return;

        const A = this._expanded ? this._allow : 0;
        const extra = this._expanded ? this._extraH : 0;
        const restBgW = this._restBgW;
        const rootW = restBgW + 2 * A;
        const rootH = this._bgH + extra;
        const monCx = mon.x + mon.width / 2;

        this._rootX = Math.round(monCx - rootW / 2);
        this._rootY = mon.y + mon.height - this._margin - rootH;
        this._curA = A;
        this._curExtra = extra;

        this._root.set_position(this._rootX, this._rootY);
        this._root.set_size(rootW, rootH);

        this._sensor.set_position(A, 0);
        this._sensor.set_size(restBgW, rootH);
        this._bg.set_position(A, extra);
        this._bg.set_size(restBgW, this._bgH);
        this._sheen.set_position(A + 1, extra + 1);
        this._sheen.set_size(Math.max(0, restBgW - 2), Math.round(this._bgH * 0.5));

        const gw = this._glowActor.width;
        this._glowActor.set_position(A + Math.round((restBgW - gw) / 2), extra + 1);

        this._layoutBlurHost();

        const iconBottom = extra + this._padTop + this._base;
        const centre = A + restBgW / 2;
        for (const e of this._entries) {
            const cx = centre + e.restOffset;
            if (e.kind === 'sep') {
                e.actor.set_position(
                    Math.round(cx - e.actor.width / 2),
                    Math.round(extra + this._padTop + (this._base - e.actor.height) / 2));
            } else {
                e.actor.set_position(Math.round(cx - this._iconMax / 2), iconBottom - this._iconMax);
                e.dot?.set_position(
                    Math.round(cx - this._dotW / 2),
                    extra + this._bgH - Math.round(this._padBottom / 2) - Math.round(this._dotH / 2));
            }
        }

        // Hot edge
        const edgeW = restBgW + 200;
        this._edge.set_position(Math.round(monCx - edgeW / 2), mon.y + mon.height - 2);
        this._edge.set_size(edgeW, 2);

        // Reserved screen space (always the *resting* size of the dock).
        const depth = this._bgH + this._margin + STRUT_GAP;
        this._strut.set_position(Math.round(monCx - restBgW / 2), mon.y + mon.height - depth);
        this._strut.set_size(restBgW, depth);
    }

    _setExpanded(value) {
        if (this._expanded === value)
            return;
        this._expanded = value;
        this._allocate();
    }

    // The glass grows with its content - as a GPU scale of the pre-rendered
    // texture, so the CSS (gradient / shadow) is never re-rendered.
    _applyGlassScale() {
        const sx = this._curBgW / this._restBgW;
        if (Math.abs(sx - this._bgSx) <= 1e-4)
            return;
        this._bg.set_scale(sx, 1);
        this._sheen.set_scale(sx, 1);
        this._sensor.set_scale(sx, 1);
        this._blurHost?.set_scale(sx, 1);
        this._bgSx = sx;
    }

    // Light that glides after the pointer.
    _applyGlow(monCx) {
        const sp = this._spx - monCx;
        const gHalf = this._glowActor.width / 2;
        const lim = Math.max(0, this._curBgW / 2 - gHalf / 2);
        const gtx = clamp(sp, -lim, lim);
        if (Math.abs(gtx - this._glowTx) > 0.05) {
            this._glowActor.translation_x = gtx;
            this._glowTx = gtx;
        }
        const op = Math.round(clamp(this._engage, 0, 1) * 255);
        if (op !== this._glowActor.opacity)
            this._glowActor.opacity = op;
    }

    // Per-frame work: transforms only.
    _applyTransforms(monCx) {
        const entries = this._entries;
        const amp = (this._mag - 1) * this._engage;
        const inv = this._invTwoSigSq;
        const cut2 = this._waveCut2;
        const sp = this._spx - monCx;
        const now = GLib.get_monotonic_time();

        let total = this._gapsTotal;
        let protrusion = 0;
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            if (e.magnify) {
                const d = sp - e.restOffset;
                const d2 = d * d;
                e.scale = d2 > cut2 || amp < 0.0005 ? 1 : 1 + amp * Math.exp(-d2 * inv);
                const p = e.scale * this._base - this._base - this._padTop;
                if (p > protrusion)
                    protrusion = p;
            }
            e.w = e.restW * e.scale;
            total += e.w;
        }
        this._protrusion = protrusion;

        const k = this._base / this._iconMax;
        let x = -total / 2;
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            const cx = x + e.w / 2;
            e.curRel = cx;
            x += e.w + this._gap;

            const tx = cx - e.restOffset;
            if (e.lockUntil > now) {
                // being animated by a drop: only keep its dot in step
                if (e.dot)
                    e.dot.translation_x = tx;
                continue;
            }
            if (Math.abs(tx - e.tx) > 0.05) {
                e.actor.translation_x = tx;
                if (e.dot)
                    e.dot.translation_x = tx;
                e.tx = tx;
            }
            if (e.magnify) {
                const s = e.scale * k;
                if (Math.abs(s - e.sc) > 1e-4) {
                    e.actor.set_scale(s, s);
                    e.sc = s;
                }
            }
        }

        this._curBgW = total + 2 * this._padX;
        this._applyGlassScale();
        this._applyGlow(monCx);
    }

    // "Is the pointer on the dock?" - the zone matches what the sensor
    // actor covers: the glass itself, plus (only while zoomed) the space the
    // enlarged icons actually occupy above it. Nothing more.
    _pointerInDock(px, py, mon) {
        const half = this._curBgW / 2;
        const cx = mon.x + mon.width / 2;
        if (px < cx - half || px >= cx + half)
            return false;

        const bottom = mon.y + mon.height - this._margin;
        let top = bottom - this._bgH;
        if (this._expanded)
            top -= Math.max(0, this._protrusion) + (this._hovering ? 6 : 0);
        return py >= top && py < bottom;
    }

    _updateLabel(hovering, px, monCx) {
        let hovered = null;
        if (hovering && this._showLabels && !this._menu) {
            for (const e of this._entries) {
                if (e.kind !== 'sep' && Math.abs(px - (monCx + e.curRel)) <= e.w / 2) {
                    hovered = e;
                    break;
                }
            }
        }

        if (!hovered) {
            if (this._hoveredEntry) {
                this._hoveredEntry = null;
                this._label.hide();
            }
            return;
        }

        if (hovered !== this._hoveredEntry) {
            const first = !this._hoveredEntry;
            this._hoveredEntry = hovered;
            this._label.set_text(hovered.label);
            this._label.show();
            const [, w] = this._label.get_preferred_width(-1);
            const [, h] = this._label.get_preferred_height(w);
            this._labelW = w;
            this._labelH = h;
            this._labelX = NaN;
            if (first) {
                this._label.opacity = 0;
                this._label.ease({opacity: 255, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            }
        }

        const top = this._rootY + this._curExtra + this._padTop + this._base - hovered.scale * this._base;
        const x = Math.round(monCx + hovered.curRel - this._labelW / 2);
        const y = Math.round(top - this._labelH - 10);
        if (x !== this._labelX || y !== this._labelY) {
            this._label.set_position(x, y);
            this._labelX = x;
            this._labelY = y;
        }
    }

    // ------------------------------------------------------------------
    // Frame loop (frame-clock synced, stops when idle)
    // ------------------------------------------------------------------

    _startLoop() {
        if (this._laterId || !this._root || this._hidden)
            return;
        this._lastTime = GLib.get_monotonic_time();
        this._laterId = this._laters
            ? this._laters.add(Meta.LaterType.BEFORE_REDRAW, this._frameCb)
            : Meta.later_add(Meta.LaterType.BEFORE_REDRAW, this._frameCb);
        // Make sure a frame is actually scheduled.
        this._bg?.queue_redraw();
    }

    _stopLoop() {
        if (!this._laterId)
            return;
        if (this._laters)
            this._laters.remove(this._laterId);
        else
            Meta.later_remove(this._laterId);
        this._laterId = 0;
    }

    // Exception-safe: one bad frame must never leave a stale loop id behind,
    // because a non-zero id is what stops new loops from starting.
    _frame() {
        try {
            return this._frameStep();
        } catch (e) {
            console.error(`[liquid-glass-dock] animation frame failed: ${e}`);
            this._laterId = 0;
            this._startWatchdog();
            return GLib.SOURCE_REMOVE;
        }
    }

    _frameStep() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!this._root || !mon) {
            this._laterId = 0;
            return GLib.SOURCE_REMOVE;
        }

        const now = GLib.get_monotonic_time();
        const dt = clamp((now - this._lastTime) / 1e6, 0.001, 0.033);
        this._lastTime = now;

        const monCx = mon.x + mon.width / 2;
        const [px, py] = global.get_pointer();
        const dragging = !!this._drag;
        const hovering = !dragging && !this._hidden && this._pointerInDock(px, py, mon);

        if (hovering !== this._hovering)
            this._onHoverChanged(hovering, px);

        // Engage envelope: slight overshoot on enter, soft settle on exit.
        const target = hovering ? 1 : 0;
        if (!this._animationsOn) {
            this._engage = target;
            this._engageVel = 0;
        } else {
            const k = ENGAGE_STIFFNESS * this._speed * this._speed;
            const c = 2 * Math.sqrt(k) * ENGAGE_DAMPING_RATIO;
            this._engageVel += ((target - this._engage) * k - this._engageVel * c) * dt;
            this._engage += this._engageVel * dt;
            if (this._engage < 0) {
                this._engage = 0;
                if (this._engageVel < 0)
                    this._engageVel = 0;
            }
        }

        const engSettled = Math.abs(target - this._engage) < 0.002 && Math.abs(this._engageVel) < 0.02;
        if (engSettled) {
            this._engage = target;
            this._engageVel = 0;
        }

        if (dragging) {
            this._applyDragTransforms(mon, monCx, px, py, dt);
            return GLib.SOURCE_CONTINUE;
        }

        if (hovering)
            this._spx += (px - this._spx) * (1 - Math.exp(-dt * POINTER_SMOOTHING * this._speed));
        const ptrSettled = !hovering || Math.abs(px - this._spx) < 0.3;

        this._applyTransforms(monCx);
        this._updateLabel(hovering, px, monCx);

        if (engSettled && ptrSettled) {
            if (!hovering)
                this._setExpanded(false);
            this._laterId = 0;
            if (hovering)
                this._startWatchdog();   // idle while zoomed: keep an eye on the pointer
            return GLib.SOURCE_REMOVE;   // nothing moves -> no more frames requested
        }
        return GLib.SOURCE_CONTINUE;
    }

    _onHoverChanged(hovering, px) {
        this._hovering = hovering;
        if (hovering) {
            this._cancelUnreveal();
            if (this._engage < 0.02)
                this._spx = px;
            this._setExpanded(true);
            this._startWatchdog();
        } else if (this._visibility !== 'always') {
            this._scheduleUnreveal(this._hideDelay);
        }
        this._updateVisibility();
    }

    // Safety net. While the dock is zoomed and the frame loop is idle, check
    // every so often that the pointer is still where we think it is. If an
    // event was ever missed, this puts the dock back in step. It switches
    // itself off as soon as the dock is fully at rest.
    _startWatchdog() {
        if (this._wdId || !this._root)
            return;
        const [px, py] = global.get_pointer();
        this._wdPx = px;
        this._wdPy = py;
        this._wdId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WATCHDOG_MS, () => this._watchdog());
    }

    _watchdog() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!this._root || !mon || this._hidden) {
            this._wdId = 0;
            return GLib.SOURCE_REMOVE;
        }
        if (this._laterId || this._drag)
            return GLib.SOURCE_CONTINUE;      // the loop is handling it

        const [px, py] = global.get_pointer();
        const inside = this._pointerInDock(px, py, mon);
        const moved = px !== this._wdPx || py !== this._wdPy;
        this._wdPx = px;
        this._wdPy = py;

        const zoomed = this._engage > 0.001 || this._expanded;
        if (inside !== this._hovering || (inside && moved) || (!inside && zoomed))
            this._startLoop();

        if (!inside && !this._hovering && !zoomed) {
            this._wdId = 0;
            return GLib.SOURCE_REMOVE;        // fully at rest: stop watching
        }
        return GLib.SOURCE_CONTINUE;
    }

    // ------------------------------------------------------------------
    // Visibility: overview, fullscreen hide, smart hide, auto hide
    // ------------------------------------------------------------------

    // Coalesces bursts of window events (a window drag emits one per frame).
    _queueVisibility() {
        if (this._visTimerId)
            return;
        this._visTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, VISIBILITY_DEBOUNCE_MS, () => {
            this._visTimerId = 0;
            this._updateVisibility();
            return GLib.SOURCE_REMOVE;
        });
    }

    _queueSmart() {
        if (this._visibility === 'smart')
            this._queueVisibility();
    }

    // Smart hide is event driven: it listens to the windows themselves
    // instead of polling. Only connected while "smart" mode is selected.
    _syncWindowWatch() {
        if (this._visibility !== 'smart') {
            this._unwatchWindows();
            return;
        }
        if (this._windowSigs)
            return;

        this._windowSigs = new Map();
        for (const actor of global.get_window_actors())
            this._watchWindow(actor.meta_window);
        this._displayCreatedId = global.display.connect('window-created', (_d, w) => {
            this._watchWindow(w);
            this._queueVisibility();
        });
    }

    _watchWindow(w) {
        if (!w || this._windowSigs.has(w))
            return;
        const queue = () => this._queueVisibility();
        const ids = [
            w.connect('position-changed', queue),
            w.connect('size-changed', queue),
            w.connect('notify::minimized', queue),
            w.connect('workspace-changed', queue),
        ];
        ids.push(w.connect('unmanaged', () => {
            this._windowSigs?.delete(w);
            this._queueVisibility();
        }));
        this._windowSigs.set(w, ids);
    }

    _unwatchWindows() {
        if (this._displayCreatedId) {
            global.display.disconnect(this._displayCreatedId);
            this._displayCreatedId = 0;
        }
        if (!this._windowSigs)
            return;
        for (const [w, ids] of this._windowSigs) {
            for (const id of ids) {
                try {
                    w.disconnect(id);
                } catch (_e) {
                    // window already gone
                }
            }
        }
        this._windowSigs = null;
    }

    _reveal() {
        if (!this._hidden)
            return;
        this._revealed = true;
        this._scheduleUnreveal(Math.max(1200, this._hideDelay));
        this._updateVisibility();
    }

    _scheduleUnreveal(ms) {
        this._cancelUnreveal();
        this._unrevealId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._unrevealId = 0;
            this._revealed = false;
            this._updateVisibility();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelUnreveal() {
        if (!this._unrevealId)
            return;
        GLib.source_remove(this._unrevealId);
        this._unrevealId = 0;
    }

    _overlapsWindow() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return false;
        const top = mon.y + mon.height - this._margin - this._bgH - 6;
        const left = mon.x + mon.width / 2 - this._restBgW / 2 - 6;
        const right = left + this._restBgW + 12;
        const ws = global.workspace_manager.get_active_workspace();
        const primary = Main.layoutManager.primaryIndex;

        for (const actor of global.get_window_actors()) {
            const w = actor.meta_window;
            if (!w || w.minimized || w.get_monitor() !== primary)
                continue;
            if (!w.located_on_workspace(ws))
                continue;
            const t = w.get_window_type();
            if (t !== Meta.WindowType.NORMAL && t !== Meta.WindowType.DIALOG &&
                t !== Meta.WindowType.MODAL_DIALOG)
                continue;
            const r = w.get_frame_rect();
            if (r.x < right && r.x + r.width > left && r.y + r.height > top)
                return true;
        }
        return false;
    }

    _updateVisibility() {
        if (!this._root)
            return;

        const mon = Main.layoutManager.primaryMonitor;
        let forced = false;
        let hide = false;

        if (this._inOverview) {
            // Our dock *is* the overview dash, unless the user opted out.
            forced = !this._replaceDash;
            hide = forced;
        } else if (this._hideInFullscreen && mon?.inFullscreen) {
            forced = true;
            hide = true;
        } else if (this._visibility !== 'always') {
            const keep = this._hovering || this._revealed || !!this._menu || !!this._drag;
            if (this._visibility === 'autohide')
                hide = !keep;
            else
                hide = !keep && this._overlapsWindow();
        }

        const instant = forced || this._inOverview || !this._animationsOn;
        this._setHidden(hide, instant);
        this._setEdgeActive(hide && !forced && this._visibility !== 'always');
    }

    _setHidden(hidden, instant) {
        if (hidden === this._hidden)
            return;
        this._hidden = hidden;
        this._root.remove_all_transitions();

        const offset = this._bgH + this._extraH + this._margin + 70;
        const dur = Math.round(260 / this._speed);

        if (hidden) {
            this._stopLoop();
            this._endPress(0, 0, false);
            this._hovering = false;
            this._engage = 0;
            this._engageVel = 0;
            this._hoveredEntry = null;
            this._label.hide();
            this._closeMenu();
            this._setExpanded(false);
            this._applyTransforms(this._monitorCenterX());

            if (instant) {
                this._root.translation_y = offset;
                this._root.opacity = 0;
                this._detachRoot();
            } else {
                this._root.ease({
                    translation_y: offset,
                    opacity: 0,
                    duration: dur,
                    mode: Clutter.AnimationMode.EASE_IN_CUBIC,
                    onComplete: () => {
                        if (this._hidden)
                            this._detachRoot();
                    },
                });
            }
        } else {
            this._attachRoot();
            if (instant) {
                this._root.translation_y = 0;
                this._root.opacity = 255;
            } else {
                this._root.translation_y = offset;
                this._root.ease({
                    translation_y: 0,
                    opacity: 255,
                    duration: Math.round(320 / this._speed),
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            }
        }
    }

    // While hidden the dock is removed from the shell's input region, so it
    // can never swallow clicks.
    _attachRoot() {
        if (!this._rootTracked) {
            Main.layoutManager.trackChrome(this._root, CHROME_PARAMS);
            this._rootTracked = true;
        }
        this._root.show();
    }

    _detachRoot() {
        if (this._rootTracked) {
            Main.layoutManager.untrackChrome(this._root);
            this._rootTracked = false;
        }
        this._root.hide();
    }

    _setEdgeActive(active) {
        if (active && !this._edgeTracked) {
            this._edge.show();
            Main.layoutManager.trackChrome(this._edge, CHROME_PARAMS);
            this._edgeTracked = true;
        } else if (!active && this._edgeTracked) {
            Main.layoutManager.untrackChrome(this._edge);
            this._edgeTracked = false;
            this._edge.hide();
        }
    }
}
