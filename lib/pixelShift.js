'use strict';

import GObject from 'gi://GObject';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// Import error handling and utilities
import { ExtensionError } from './errors.js';
import { metrics } from './metrics.js';
import { removeSource } from './compatibility.js';

// Defined as a frozen object for immutability
const CONSTANTS = Object.freeze({
    DEFAULT_AMOUNT: 4, // maximum offset from home, in logical pixels
    MAX_AMOUNT: 10,
    DEFAULT_INTERVAL: 120, // seconds between 1 px steps
    // Extra wait after the login animation before the first offset, so the
    // frames around the end of the animation are done
    STARTUP_SETTLE_MS: 2000,
    SETTINGS: {
        DEBUG_MODE: 'debug-mode',
        PIXEL_SHIFT_ENABLED: 'pixel-shift-enabled',
        PIXEL_SHIFT_INTERVAL: 'pixel-shift-interval',
        PIXEL_SHIFT_AMOUNT: 'pixel-shift-amount',
        PIXEL_SHIFT_STEP: 'pixel-shift-step'
    },
    PERFORMANCE_BUDGET: {
        SHIFT_OPERATION: 5 // milliseconds
    }
});

// Taskbars and docks that draw indicators right at the screen edge
const DASH_TO_PANEL_UUID = 'dash-to-panel@jderose9.github.com';
const DOCK_UUIDS = ['ubuntu-dock@ubuntu.com', 'dash-to-dock@micxgx.gmail.com'];
const DOCK_SCHEMA = 'org.gnome.shell.extensions.dash-to-dock';
const NO_EDGES = Object.freeze({top: false, bottom: false, left: false, right: false});

/**
 * Screen edges the desktop must never be shifted towards, because a
 * taskbar or dock sits there with content (window indicator lines, running
 * dots) in its outermost pixels, which a shift would push off screen.
 * Covers Dash to Panel (every panel it shows) and Ubuntu Dock / Dash to
 * Dock. The stock GNOME top bar is not included: its contents are padded
 * away from the edge, so trimming a few pixels hides nothing.
 * @returns {{top: boolean, bottom: boolean, left: boolean, right: boolean}}
 */
export function detectProtectedEdges() {
    const edges = {...NO_EDGES};
    const mark = side => {
        if (side === St.Side.TOP) edges.top = true;
        else if (side === St.Side.BOTTOM) edges.bottom = true;
        else if (side === St.Side.LEFT) edges.left = true;
        else if (side === St.Side.RIGHT) edges.right = true;
    };
    const active = uuid => Main.extensionManager?.lookup(uuid)?.state === 1;
    try {
        if (active(DASH_TO_PANEL_UUID)) {
            for (const panel of globalThis.global?.dashToPanel?.panels ?? [])
                mark(panel?.geom?.position);
        }
        const dockUuid = DOCK_UUIDS.find(active);
        if (dockUuid) {
            let schema = Gio.SettingsSchemaSource.get_default()?.lookup(DOCK_SCHEMA, true);
            const dir = Main.extensionManager.lookup(dockUuid)?.dir?.get_child('schemas');
            if (!schema && dir?.query_exists(null)) {
                schema = Gio.SettingsSchemaSource.new_from_directory(dir.get_path(),
                    Gio.SettingsSchemaSource.get_default(), false).lookup(DOCK_SCHEMA, false);
            }
            if (schema) {
                const position = new Gio.Settings({settings_schema: schema}).get_string('dock-position');
                mark({TOP: St.Side.TOP, BOTTOM: St.Side.BOTTOM, LEFT: St.Side.LEFT, RIGHT: St.Side.RIGHT}[position]);
            }
        }
    } catch (error) {
        console.error(`[OLED Care] [PixelShift] Could not detect panel edges: ${error.message}`);
    }
    return edges;
}

/**
 * The pixel shift walk: every offset the desktop may take, in order, with
 * consecutive offsets exactly 1 px apart and each offset appearing once.
 *
 * With no protected edges this is a square spiral of the (2r+1) x (2r+1)
 * offsets around home, starting at (0, 0). With protected edges, offsets
 * that would move the desktop towards them are left out (e.g. a bottom
 * taskbar allows only y <= 0, i.e. upward shifts), and the remaining
 * rectangle is walked row by row in a zigzag starting from one corner.
 * @param {number} radius - maximum offset in pixels
 * @param {{top: boolean, bottom: boolean, left: boolean, right: boolean}} [edges]
 *   edges the desktop must not be shifted towards
 * @returns {Array<{x: number, y: number}>}
 */
export function buildShiftPath(radius, edges = NO_EDGES) {
    if (edges.top || edges.bottom || edges.left || edges.right) {
        // Positive translation_x moves the desktop right, towards the right
        // edge; positive translation_y moves it down, towards the bottom
        const xMin = edges.left ? 0 : -radius, xMax = edges.right ? 0 : radius;
        const yMin = edges.top ? 0 : -radius, yMax = edges.bottom ? 0 : radius;
        const path = [];
        let forward = true;
        for (let y = yMax; y >= yMin; y--) {
            for (let i = 0; i <= xMax - xMin; i++)
                path.push({x: forward ? xMin + i : xMax - i, y});
            forward = !forward;
        }
        return path;
    }

    const total = (2 * radius + 1) ** 2;
    const path = [{x: 0, y: 0}];
    const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]];
    let x = 0, y = 0, leg = 1, dir = 0;
    while (path.length < total) {
        // Leg lengths go 1, 1, 2, 2, 3, 3, ...
        for (let turn = 0; turn < 2 && path.length < total; turn++, dir++) {
            const [dx, dy] = dirs[dir % 4];
            for (let i = 0; i < leg && path.length < total; i++) {
                x += dx;
                y += dy;
                path.push({x, y});
            }
        }
        leg++;
    }
    return path;
}

/**
 * Number of steps in one full cycle: out along the spiral and back again,
 * so the move from the last step to the first is also 1 px.
 * @param {Array} path - from buildShiftPath()
 * @returns {number}
 */
export function cycleLength(path) {
    return Math.max(1, 2 * path.length - 2);
}

/**
 * Offset for a step of the out-and-back cycle
 * @param {Array} path - from buildShiftPath()
 * @param {number} step - any integer; wraps around the cycle
 * @returns {{x: number, y: number}}
 */
export function positionForStep(path, step) {
    const cycle = cycleLength(path);
    const s = ((step % cycle) + cycle) % cycle;
    return path[s < path.length ? s : cycle - s];
}

/**
 * Custom error class for pixel shift operations
 */
class PixelShiftError extends ExtensionError {
    constructor(message, options = {}) {
        super(message, {
            ...options,
            context: options.context || 'pixelshift'
        });
        this.name = 'PixelShiftError';
    }

    static operationFailed(operation, cause) {
        return new PixelShiftError(`Failed to perform pixel shift operation: ${operation}`, {
            cause,
            context: 'operation',
            metadata: { operation }
        });
    }
}

/**
 * Manages pixel shifting to prevent OLED burn-in
 * Translates Main.layoutManager.uiGroup (which contains every window and all
 * shell chrome). The stage itself is the root of the scene graph and
 * transforms on it are not honoured by mutter.
 *
 * The offset walks a square spiral out to `pixel-shift-amount` pixels and
 * back, 1 px per `pixel-shift-interval`, so every offset in the square gets
 * the same time on screen and no move is ever bigger than 1 px. The current
 * step is saved so the walk resumes where it left off after a restart.
 */
export default class PixelShift extends GObject.Object {
    // Static initialization block for constants
    static {
        this.REQUIRED_SETTINGS = Object.values(CONSTANTS.SETTINGS);
    }

    // Private field declarations (initializers moved to constructor for GObject compatibility)
    #settings;
    #stage;
    #currentShift;
    #path;
    #pathKey;
    #step;
    #pixelShiftTimeout;
    #startupCompleteId;
    #backdrop;
    #strutGuard;
    #extensionStateId;
    #edgeRecheckId;
    #startupSettleTimeout;
    #debug;
    #resourceManager;
    #signalManager;
    #abortController;
    #settingConnections;

    /**
     * Constructor for the PixelShift component
     * @param {object} settings - GSettings instance
     */
    constructor(settings) {
        super();

        // Initialize fields in constructor (class field initializers don't run in GObject classes)
        this.#stage = null;
        this.#currentShift = { x: 0, y: 0 };
        this.#path = buildShiftPath(CONSTANTS.DEFAULT_AMOUNT);
        this.#pathKey = null;
        this.#step = 0;
        this.#pixelShiftTimeout = null;
        this.#startupCompleteId = null;
        this.#startupSettleTimeout = null;
        this.#backdrop = null;
        this.#strutGuard = null;
        this.#extensionStateId = null;
        this.#edgeRecheckId = null;
        this.#resourceManager = null;
        this.#signalManager = null;
        this.#abortController = new AbortController();
        this.#settingConnections = [];

        try {
            this.#settings = settings;

            // Shift the shell's root UI group (windows + panel + overlays)
            this.#stage = Main.layoutManager.uiGroup;
            
            // Initialize debug mode based on settings
            const debugMode = this.#settings?.get_boolean(CONSTANTS.SETTINGS.DEBUG_MODE) ?? false;
            this.#debug = debugMode ? this.#logDebug.bind(this) : () => {};
            
            // Validate required settings
            this.#validateSettings();
            
            this.#debug('PixelShift component constructed');
            
            // Start tracking performance
            metrics.setEnabled(debugMode);
        } catch (error) {
            console.error(`[OLED Care] [PixelShift] Construction error: ${error.message}`);
            throw error;
        }
    }
    
    /**
     * Set the resource manager for memory management
     * @param {ResourceManager} manager - The resource manager instance
     */
    setResourceManager(manager) {
        this.#resourceManager = manager;
        this.#debug('Resource manager set');
    }
    
    /**
     * Set the signal manager for signal tracking
     * @param {SignalManager} manager - The signal manager instance
     */
    setSignalManager(manager) {
        this.#signalManager = manager;
        this.#debug('Signal manager set');
    }

    /**
     * Validate required settings
     * @private
     * @throws {PixelShiftError} If settings validation fails
     */
    #validateSettings() {
        if (!this.#settings) {
            throw new PixelShiftError('Settings object is null or undefined', {
                context: 'validation'
            });
        }

        const schemas = this.#settings.list_keys();
        
        for (const setting of PixelShift.REQUIRED_SETTINGS) {
            if (!schemas.includes(setting)) {
                this.#debug(`Warning: Required setting '${setting}' not found in schema`);
            }
        }
    }

    /**
     * Log a debug message
     * @param {string} message - Message to log
     * @private
     */
    #logDebug(message) {
        console.log(`[OLED Care] [PixelShift] ${message}`);
        
        // Track debug message in metrics
        metrics.incrementCounter('debug_messages', 1, { component: 'PixelShift' });
    }

    /**
     * Initialize the component
     */
    init() {
        const initTimer = metrics.startTimer('pixelshift_init');
        
        try {
            this.#debug('Initializing pixel shift');
            
            // Initialize based on current settings
            if (this.#settings?.get_boolean(CONSTANTS.SETTINGS.PIXEL_SHIFT_ENABLED) ?? false) {
                this.#startPixelShift();
            }

            // Connect to settings changes
            this.#connectSettingsSignals();
            
            this.#debug('Pixel shift initialized');
            initTimer.stop();
        } catch (error) {
            initTimer.addLabels({ error: true });
            initTimer.stop();
            
            this.#debug(`Error in init: ${error.message}`);
            throw PixelShiftError.operationFailed('init', error);
        }
    }
    
    /**
     * Connect to settings change signals
     * @private
     */
    #connectSettingsSignals() {
        if (!this.#signalManager || !this.#settings) return;
        
        // Connect to pixel shift enabled setting
        const enabledId = this.#signalManager.connect(
            this.#settings,
            `changed::${CONSTANTS.SETTINGS.PIXEL_SHIFT_ENABLED}`,
            () => {
                if (this.#settings.get_boolean(CONSTANTS.SETTINGS.PIXEL_SHIFT_ENABLED)) {
                    this.#startPixelShift();
                } else {
                    this.#stopPixelShift();
                }
            },
            'pixel-shift-enabled'
        );
        
        // Connect to pixel shift interval setting
        const intervalId = this.#signalManager.connect(
            this.#settings,
            `changed::${CONSTANTS.SETTINGS.PIXEL_SHIFT_INTERVAL}`,
            () => {
                if (this.#settings.get_boolean(CONSTANTS.SETTINGS.PIXEL_SHIFT_ENABLED)) {
                    this.#restartPixelShift();
                }
            },
            'pixel-shift-interval'
        );
        
        // A new range starts the walk again from home
        const amountId = this.#signalManager.connect(
            this.#settings,
            `changed::${CONSTANTS.SETTINGS.PIXEL_SHIFT_AMOUNT}`,
            () => {
                this.#saveStep(0);
                if (this.#settings.get_boolean(CONSTANTS.SETTINGS.PIXEL_SHIFT_ENABLED)) {
                    this.#restartPixelShift();
                }
            },
            'pixel-shift-amount'
        );

        // Store connection IDs for cleanup
        this.#settingConnections.push(enabledId, intervalId, amountId);
    }

    /**
     * Enable the component
     */
    enable() {
        this.#debug('Enabling pixel shift');
        if (this.#settings?.get_boolean(CONSTANTS.SETTINGS.PIXEL_SHIFT_ENABLED) ?? false) {
            this.#startPixelShift();
        }
    }

    /**
     * Disable the component
     */
    disable() {
        this.#debug('Disabling pixel shift');
        this.#stopPixelShift();
    }

    /**
     * Update based on settings changes
     */
    update() {
        this.#debug('Updating pixel shift settings');
        this.#restartPixelShift();
    }

    /**
     * Clean up resources before destruction
     */
    async destroy() {
        this.#debug('Destroying pixel shift');
        
        // Cancel any pending operations
        this.#abortController.abort('Component destruction');
        
        // Stop pixel shifting
        this.#stopPixelShift();
        
        // Disconnect any remaining signals via signal manager
        if (this.#signalManager) {
            for (const id of this.#settingConnections) {
                this.#signalManager.disconnect(id);
            }
            this.#settingConnections = [];
        }
        
        this.#debug('Pixel shift destroyed');
    }

    /**
     * Start pixel shifting
     * @private
     */
    #startPixelShift() {
        const timer = metrics.startTimer('start_pixel_shift');
        
        try {
            this.#debug('Starting pixel shift');
            
            // Stop any existing shift first
            this.#stopPixelShift();

            // During the login animation GNOME draws its startup background
            // (the login-screen colour, not black) behind the UI group. Shifting
            // then exposes it in the uncovered edge strip, and on some GPU
            // drivers that colour is never cleared from every frame buffer
            // afterwards, so the strip keeps flashing. Wait until the
            // animation is over and the background is gone.
            if (Main.layoutManager?._startingUp) {
                this.#debug('Waiting for the login animation before shifting');
                this.#startupCompleteId = Main.layoutManager.connect('startup-complete', () => {
                    Main.layoutManager.disconnect(this.#startupCompleteId);
                    this.#startupCompleteId = null;
                    this.#startupSettleTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                        CONSTANTS.STARTUP_SETTLE_MS, () => {
                            this.#startupSettleTimeout = null;
                            if (this.#settings?.get_boolean(CONSTANTS.SETTINGS.PIXEL_SHIFT_ENABLED))
                                this.#startPixelShift();
                            return GLib.SOURCE_REMOVE;
                        });
                });
                timer.stop();
                return;
            }

            const interval = this.#readInt(CONSTANTS.SETTINGS.PIXEL_SHIFT_INTERVAL, CONSTANTS.DEFAULT_INTERVAL);
            const intervalMs = interval * 1000;

            // Resume the walk where it left off
            const amount = Math.min(CONSTANTS.MAX_AMOUNT,
                Math.max(1, this.#readInt(CONSTANTS.SETTINGS.PIXEL_SHIFT_AMOUNT, CONSTANTS.DEFAULT_AMOUNT)));
            this.#pathKey = null;
            this.#refreshPath(amount);
            this.#watchEdgeExtensions();
            this.#step = this.#readInt(CONSTANTS.SETTINGS.PIXEL_SHIFT_STEP, 0) % cycleLength(this.#path);
            this.#applyShift(positionForStep(this.#path, this.#step));
            
            // Create new timeout
            this.#pixelShiftTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, intervalMs, () => {
                try {
                    return this.#shiftPixels();
                } catch (error) {
                    this.#debug(`Error in pixel shift: ${error.message}`);
                    return GLib.SOURCE_CONTINUE; // Continue despite errors
                }
            });
            
            // The timeout is owned and removed by #stopPixelShift(); it is
            // deliberately not handed to the GC-driven ResourceManager, which
            // would try to remove it a second time.

            this.#debug(`Pixel shift started: up to ${amount} px, 1 px every ${interval} s, at step ${this.#step}/${cycleLength(this.#path)}`);
            timer.stop();
        } catch (error) {
            timer.addLabels({ error: true });
            timer.stop();
            
            this.#debug(`Error starting pixel shift: ${error.message}`);
            throw PixelShiftError.operationFailed('start', error);
        }
    }

    /**
     * Stop pixel shifting
     * @private
     */
    #stopPixelShift() {
        const timer = metrics.startTimer('stop_pixel_shift');
        
        try {
            this.#debug('Stopping pixel shift');
            
            // Remove timeout if it exists
            removeSource(this.#pixelShiftTimeout);
            this.#pixelShiftTimeout = null;

            // Cancel a start that is still waiting for the login animation
            if (this.#startupCompleteId !== null) {
                Main.layoutManager.disconnect(this.#startupCompleteId);
                this.#startupCompleteId = null;
            }
            removeSource(this.#startupSettleTimeout);
            this.#startupSettleTimeout = null;
            
            // Reset any existing shift
            this.#resetShift();
            this.#removeBackdrop();
            this.#removeStrutGuard();
            this.#unwatchEdgeExtensions();
            
            this.#debug('Pixel shift stopped');
            timer.stop();
        } catch (error) {
            timer.addLabels({ error: true });
            timer.stop();
            
            this.#debug(`Error stopping pixel shift: ${error.message}`);
        }
    }

    /**
     * Restart pixel shifting
     * @private
     */
    #restartPixelShift() {
        this.#debug('Restarting pixel shift');
        this.#stopPixelShift();
        this.#startPixelShift();
    }

    /**
     * Perform the actual pixel shift using Clutter Stage transformations
     * @returns {number} GLib source continuation flag
     * @private
     */
    #shiftPixels() {
        const timer = metrics.startTimer('shift_pixels_operation');
        
        try {
            if (!this.#stage) {
                this.#debug('Stage not available, skipping pixel shift');
                return GLib.SOURCE_CONTINUE;
            }

            // Re-check which edges have a taskbar or dock (one may have been
            // moved, enabled or disabled), then take the next point of the walk
            this.#refreshPath();
            this.#saveStep((this.#step + 1) % cycleLength(this.#path));
            const newShift = positionForStep(this.#path, this.#step);
            this.#debug(`Shifting pixels to x:${newShift.x}, y:${newShift.y} (step ${this.#step})`);
            this.#applyShift(newShift);
            
            // Track successful shift
            metrics.incrementCounter('pixel_shifts');

            const duration = timer.stop();

            // Check if we exceeded performance budget
            if (duration > CONSTANTS.PERFORMANCE_BUDGET.SHIFT_OPERATION) {
                this.#debug(`Performance warning: Shift operation took ${duration.toFixed(2)}ms, budget is ${CONSTANTS.PERFORMANCE_BUDGET.SHIFT_OPERATION}ms`);
                metrics.incrementCounter('performance_budget_exceeded', 1, { operation: 'shift_pixels' });
            }
            
            return GLib.SOURCE_CONTINUE;
        } catch (error) {
            timer.addLabels({ error: true });
            timer.stop();
            
            this.#debug(`Error shifting pixels: ${error.message}`);
            metrics.incrementCounter('pixel_shift_errors');
            
            // Continue despite errors to maintain the shifting cycle
            return GLib.SOURCE_CONTINUE;
        }
    }

    /**
     * Reset any active shift
     * @private
     */
    #resetShift() {
        // Only reset if there's an active shift
        if (this.#currentShift.x !== 0 || this.#currentShift.y !== 0) {
            try {
                if (this.#stage) {
                    // Reset UI group translation to zero
                    this.#stage.set_translation(0, 0, 0);
                }
                
                this.#currentShift = { x: 0, y: 0 };
                this.#debug('Shift reset to zero');
            } catch (error) {
                this.#debug(`Error resetting shift: ${error.message}`);
            }
        }
    }

    /**
     * Rebuild the walk if the range or the protected edges changed. The step
     * is kept (wrapped into the new cycle) rather than reset, so the walk
     * keeps progressing when, e.g., Dash to Panel is off on the lock screen.
     * @param {number} [amount] - maximum offset; read from settings if omitted
     * @private
     */
    #refreshPath(amount) {
        amount ??= Math.min(CONSTANTS.MAX_AMOUNT,
            Math.max(1, this.#readInt(CONSTANTS.SETTINGS.PIXEL_SHIFT_AMOUNT, CONSTANTS.DEFAULT_AMOUNT)));
        const edges = detectProtectedEdges();
        const key = `${amount}:${edges.top}${edges.bottom}${edges.left}${edges.right}`;
        if (key === this.#pathKey) return;
        this.#pathKey = key;
        this.#path = buildShiftPath(amount, edges);
        this.#step %= cycleLength(this.#path);
        const kept = Object.entries(edges).filter(([, on]) => on).map(([side]) => side);
        this.#debug(`Pixel shift range ${amount} px${kept.length ? `, never towards: ${kept.join(', ')}` : ''} (${this.#path.length} positions)`);
    }

    /**
     * Translate the UI group to an offset
     * @param {{x: number, y: number}} shift - offset from home in pixels
     * @private
     */
    #applyShift(shift) {
        if (shift.x !== 0 || shift.y !== 0) {
            this.#ensureBackdrop();
            this.#installStrutGuard();
        }
        this.#stage?.set_translation(shift.x, shift.y, 0);
        this.#currentShift = { x: shift.x, y: shift.y };
    }

    /**
     * Put an opaque black actor on the stage, just below the UI group and
     * not shifted with it, so the edge strip a shift uncovers is painted as
     * real black content. Left to the stage clear alone, some GPU drivers
     * keep showing whatever was there before the shift (e.g. Dash to
     * Panel's window indicator lines along the bottom edge, or GNOME's
     * startup background), and screenshots do not show it.
     * @private
     */
    #ensureBackdrop() {
        if (this.#backdrop || !this.#stage) return;
        try {
            this.#backdrop = new Clutter.Actor({
                name: 'oled-care-pixel-shift-backdrop',
                background_color: new Cogl.Color({red: 0, green: 0, blue: 0, alpha: 255}),
                reactive: false,
            });
            this.#backdrop.add_constraint(new Clutter.BindConstraint({
                source: global.stage,
                coordinate: Clutter.BindCoordinate.ALL,
            }));
            global.stage.insert_child_below(this.#backdrop, this.#stage);
        } catch (error) {
            this.#debug(`Could not add pixel shift backdrop: ${error.message}`);
            this.#backdrop = null;
        }
    }

    #removeBackdrop() {
        this.#backdrop?.destroy();
        this.#backdrop = null;
    }

    /**
     * GNOME works out the space panels reserve (struts, which decide the
     * work area that maximized windows fill) from their on-screen position,
     * which includes our shift. Recalculated while shifted, a panel nudged
     * off its edge reserves nothing (windows go under it) or the wrong
     * amount. Wrap the layout manager's region update so it always sees
     * the unshifted desktop; the shift is restored before the next redraw.
     * @private
     */
    #installStrutGuard() {
        const layout = Main.layoutManager;
        if (this.#strutGuard || !layout?._updateRegions || !this.#stage) return;
        const ui = this.#stage;
        const original = layout._updateRegions;
        const hadOwn = Object.hasOwn(layout, '_updateRegions');
        // At shell shutdown the UI group is destroyed before a last region
        // update runs; do not touch it then
        const state = {uiGone: false};
        const destroyId = ui.connect('destroy', () => {
            state.uiGone = true;
        });
        const guard = function (...args) {
            if (state.uiGone)
                return original.apply(this, args);
            const tx = ui.translation_x, ty = ui.translation_y;
            if (tx === 0 && ty === 0)
                return original.apply(this, args);
            ui.set_translation(0, 0, 0);
            try {
                return original.apply(this, args);
            } finally {
                ui.set_translation(tx, ty, 0);
            }
        };
        layout._updateRegions = guard;
        this.#strutGuard = {guard, original, hadOwn, state, destroyId, ui};
        // Redo the struts now, in case they were computed while shifted
        layout._queueUpdateRegions?.();
    }

    #removeStrutGuard() {
        const layout = Main.layoutManager;
        const sg = this.#strutGuard;
        this.#strutGuard = null;
        if (!sg || !layout) return;
        if (!sg.state.uiGone)
            sg.ui.disconnect(sg.destroyId);
        // Only undo our own wrapper; if something wrapped it after us, leave it
        if (layout._updateRegions === sg.guard) {
            if (sg.hadOwn)
                layout._updateRegions = sg.original;
            else
                delete layout._updateRegions;
        }
        layout._queueUpdateRegions?.();
    }

    /**
     * Re-check the taskbar/dock edges as soon as Dash to Panel or a dock is
     * enabled or disabled (at login it may finish starting after the shift
     * does; on the lock screen it is switched off), instead of waiting for
     * the next step.
     * @private
     */
    #watchEdgeExtensions() {
        if (this.#extensionStateId !== null || !Main.extensionManager) return;
        this.#extensionStateId = Main.extensionManager.connect('extension-state-changed', (_mgr, ext) => {
            if (ext?.uuid !== DASH_TO_PANEL_UUID && !DOCK_UUIDS.includes(ext?.uuid))
                return;
            // Ignore the in-between ACTIVATING/DEACTIVATING announcements
            if (ext.state !== 1 && ext.state !== 2)
                return;
            removeSource(this.#edgeRecheckId);
            // Dash to Panel creates its panels right after it reports ACTIVE
            this.#edgeRecheckId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                this.#edgeRecheckId = null;
                if (this.#pixelShiftTimeout === null) return GLib.SOURCE_REMOVE;
                const before = this.#pathKey;
                this.#refreshPath();
                if (this.#pathKey !== before)
                    this.#applyShift(positionForStep(this.#path, this.#step));
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    #unwatchEdgeExtensions() {
        if (this.#extensionStateId !== null) {
            Main.extensionManager?.disconnect(this.#extensionStateId);
            this.#extensionStateId = null;
        }
        removeSource(this.#edgeRecheckId);
        this.#edgeRecheckId = null;
    }

    /**
     * Remember the current step, in memory and in settings
     * @param {number} step - step of the cycle
     * @private
     */
    #saveStep(step) {
        this.#step = step;
        try {
            this.#settings?.set_int(CONSTANTS.SETTINGS.PIXEL_SHIFT_STEP, step);
        } catch (error) {
            this.#debug(`Could not save pixel shift step: ${error.message}`);
        }
    }

    #readInt(key, fallback) {
        try {
            return this.#settings?.get_int(key) ?? fallback;
        } catch {
            return fallback;
        }
    }
}

// Register the GObject class instead of using decorator
PixelShift = GObject.registerClass({
    GTypeName: 'OledCarePixelShift'
}, PixelShift);
