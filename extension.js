'use strict';

import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import Shell from 'gi://Shell';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

// Import modules conditionally based on environment
const isTestEnv = GLib.getenv('G_TEST_SRCDIR') !== null;

const Main = isTestEnv 
    ? (await import('./tests/unit/mocks/main.js')).default 
    : (await import('resource:///org/gnome/shell/ui/main.js'));

import { Extension as BaseExtension } from 'resource:///org/gnome/shell/extensions/extension.js';
// PressureBarrier lives in the shell's JS layout module (there is no Shell.PressureBarrier)
import { PressureBarrier } from 'resource:///org/gnome/shell/ui/layout.js';
import { ExtensionState } from 'resource:///org/gnome/shell/misc/extensionUtils.js';

// Import compatibility layer first to register polyfills (AbortController, etc.)
import { removeSource } from './lib/compatibility.js';

// Unfocused-window dimming effect name, used to find our effect on window actors
const UNFOCUS_DIM_EFFECT_NAME = 'oled-care-unfocus-dim';

// Import feature modules
import Dimming from './lib/dimming.js';
import DisplayManager from './lib/displayManager.js';
import PixelShift from './lib/pixelShift.js';
import PixelRefresh from './lib/pixelRefresh.js';
import Indicator from './lib/indicator.js';

// Import utility modules
import SignalManager from './lib/signalManager.js';
import ResourceManager from './lib/resourceManager.js';
import { metrics, measure, timed } from './lib/metrics.js';
import { 
    ExtensionError, 
    ComponentInitError, 
    SettingsError, 
    DisplayError,
    errorRegistry
} from './lib/errors.js';


// Other extensions that replace the shell's own panel or dash. Auto-hide
// cooperates with them instead of fighting over the same actors.
const DASH_TO_PANEL_UUID = 'dash-to-panel@jderose9.github.com';
const DASH_TO_PANEL_SCHEMA = 'org.gnome.shell.extensions.dash-to-panel';
const DOCK_UUIDS = ['ubuntu-dock@ubuntu.com', 'dash-to-dock@micxgx.gmail.com'];
const DOCK_SCHEMA = 'org.gnome.shell.extensions.dash-to-dock';
// Original values of other extensions' settings that auto-hide changed,
// persisted so they can be restored even after a crash or logout.
const AUTOHIDE_BACKUP_KEY = 'autohide-saved-settings';

/**
 * Main extension class for OLED Care
 */
export default class OledCareExtension extends BaseExtension {
    // Static initialization block for constants and configuration
    static {
        this.EXTENSION_ID = 'oled-care@asplund.kim';
        this.EXTENSION_NAME = 'OLED Care';
        this.DEBUG_MODE_KEY = 'debug-mode';
        this.SCREEN_DIM_ENABLED_KEY = 'screen-dim-enabled';
        this.PIXEL_SHIFT_ENABLED_KEY = 'pixel-shift-enabled';
        this.PIXEL_REFRESH_ENABLED_KEY = 'pixel-refresh-enabled';
        
        // Component initialization timeout in milliseconds
        this.INIT_TIMEOUT = 5000;
        
        // Define component configuration for easier management
        // NOTE: Components are stored in #components Map keyed by their COMPONENTS key
        // (e.g., 'DIMMING', 'DISPLAY_MANAGER') and synced to private fields after init.
        this.COMPONENTS = Object.freeze({
            DIMMING: {
                name: 'Dimming',
                class: Dimming,
                dependencies: [],
                settingsKey: 'screen-dim-enabled'
            },
            DISPLAY_MANAGER: {
                name: 'DisplayManager',
                class: DisplayManager,
                dependencies: []
            },
            PIXEL_SHIFT: {
                name: 'PixelShift',
                class: PixelShift,
                dependencies: [],
                settingsKey: 'pixel-shift-enabled'
            },
            PIXEL_REFRESH: {
                name: 'PixelRefresh',
                class: PixelRefresh,
                dependencies: ['DISPLAY_MANAGER'],
                settingsKey: 'pixel-refresh-enabled'
            }
        });
        
        // Status codes for initialization
        this.STATUS = Object.freeze({
            INITIALIZING: 'initializing',
            READY: 'ready',
            ERROR: 'error',
            DISABLED: 'disabled'
        });
    }
    
    // Private field declarations (initializers moved to constructor for GObject compatibility)
    #dimming;
    #displayManager;
    #pixelShift;
    #pixelRefresh;
    #settings;
    #indicator;
    #signalManager;
    #resourceManager;
    #componentsReady;
    #hasErrors;
    #status;
    #abortController;
    #debugMode;
    #components;
    #initPromises;
    #metricsCallbackId;
    #errorListenerId;
    #resourceBundle;
    #bgSettings;
    #panelHidden;
    #panelStrutsRemoved;
    #dtpAutohide;
    #dashHidden;
    #overviewDashHiddenByUs;
    #extensionStateId;
    #extensionSwitchId;
    #orderGuardId = null;
    #savedPanelHeight;
    #panelBarrier;
    #panelPressure;
    #panelHideTimeoutId;
    #panelShowTimeoutId;
    #unfocusDimEnabled;
    #focusWindowId;
    #windowCreatedId;
    #panelSignalIds;
    #enableGeneration;

    /**
     * Constructor for the extension
     * @param {object} metadata - Extension metadata
     */
    constructor(metadata) {
        super(metadata);

        // Initialize fields in constructor (class field initializers don't run in GObject classes)
        this.#dimming = null;
        this.#displayManager = null;
        this.#pixelShift = null;
        this.#pixelRefresh = null;
        this.#settings = null;
        this.#indicator = null;
        this.#signalManager = null;
        this.#resourceManager = null;
        this.#componentsReady = false;
        this.#hasErrors = false;
        this.#status = OledCareExtension.STATUS.INITIALIZING;
        this.#abortController = new AbortController();
        this.#debugMode = false;
        this.#components = new Map();
        this.#initPromises = new Map();
        this.#metricsCallbackId = null;
        this.#errorListenerId = null;
        this.#resourceBundle = null;
        this.#bgSettings = null;
        this.#panelHidden = false;
        this.#panelStrutsRemoved = false;
        this.#dtpAutohide = false;
        this.#dashHidden = false;
        this.#overviewDashHiddenByUs = false;
        this.#extensionStateId = null;
        this.#extensionSwitchId = null;
        this.#savedPanelHeight = -1;
        this.#panelBarrier = null;
        this.#panelPressure = null;
        this.#panelHideTimeoutId = null;
        this.#panelShowTimeoutId = null;
        this.#unfocusDimEnabled = false;
        this.#focusWindowId = null;
        this.#windowCreatedId = null;
        this.#panelSignalIds = [];
        this.#enableGeneration = 0;
    }
    
    /**
     * Initialize error reporting system
     * @private
     */
    #initializeErrorReporting() {
        // Set up error listener
        this.#errorListenerId = errorRegistry.addErrorListener(error => {
            // Log critical errors
            if (error.level === ExtensionError.ERROR_LEVELS.CRITICAL) {
                this.#logError(`Critical error in ${error.context || 'unknown'}`, error);
            }
            
            // Update indicator if we have one
            if (this.#indicator && typeof this.#indicator.updateErrorStatus === 'function') {
                this.#indicator.updateErrorStatus(errorRegistry.getStatistics());
            }
        });
    }

    /**
     * Enable the extension
     */
    enable() {
        // Start a performance timer for the enable operation
        const enableTimer = metrics.startTimer('extension_enable');
        
        // Each enable() gets a generation number so that async initialization
        // which completes after disable() (or after a later enable()) is ignored.
        const generation = ++this.#enableGeneration;
        const isCurrent = () => generation === this.#enableGeneration && this.#settings !== null;

        try {
            this.#abortController = new AbortController();
            this.#status = OledCareExtension.STATUS.INITIALIZING;
            this.#initializeErrorReporting();

            // Initialize settings
            this.#settings = this.getSettings();

            this.#guardExtensionOrder();

            // Set up debug mode for metrics
            this.#debugMode = this.#settings?.get_boolean(OledCareExtension.DEBUG_MODE_KEY) ?? false;
            metrics.setEnabled(this.#debugMode);
            
            // Initialize managers
            this.#signalManager = new SignalManager(this.#log.bind(this));
            this.#resourceManager = new ResourceManager(this.#log.bind(this));
            
            // Create a resource bundle for the extension
            this.#resourceBundle = this.#resourceManager.createBundle();
            
            // Initialize debug mode
            this.#log('Enabling OLED Care extension');
            
            // Start frame rate monitoring if in debug mode
            if (this.#debugMode) {
                metrics.startFrameWatching();
                
                // Add metrics callback
                this.#metricsCallbackId = metrics.addCallback(update => {
                    if (update.type === 'histogram' && update.name === 'frame_time' && 
                        update.value > 100 && this.#indicator) {
                        this.#indicator.notifyPerformanceIssue(update.value);
                    }
                });
            }
            
            // Initialize components asynchronously
            this.#initializeComponentsAsync().then(() => {
                if (!isCurrent()) {
                    this.#log('Initialization finished after disable; ignoring');
                    return;
                }
                this.#status = OledCareExtension.STATUS.READY;
                this.#componentsReady = true;

                // Sync private fields from the components Map
                this.#dimming = this.#components.get('DIMMING');
                this.#displayManager = this.#components.get('DISPLAY_MANAGER');
                this.#pixelShift = this.#components.get('PIXEL_SHIFT');
                this.#pixelRefresh = this.#components.get('PIXEL_REFRESH');

                // Create and add the panel indicator now that components are ready
                this.#createIndicator();

                if (this.#indicator) {
                    this.#indicator.updateStatus(OledCareExtension.STATUS.READY);
                }

                // Connect to settings changes and apply initial settings
                this.#signalManager.connect(
                    this.#settings,
                    'changed',
                    this.#onSettingsChanged.bind(this),
                    'settings-changed'
                );
                this.#onSettingsChanged();

                // Record the completion of async initialization
                metrics.incrementCounter('initialization_complete');
                enableTimer.addLabels({ status: 'success', phase: 'complete' });
                enableTimer.stop();

                this.#log('OLED Care extension fully initialized');
            }).catch(error => {
                if (!isCurrent())
                    return;
                this.#status = OledCareExtension.STATUS.ERROR;
                this.#logError('Async initialization error', error);

                // Still create indicator so user can see error status
                this.#createIndicator();

                if (this.#indicator) {
                    this.#indicator.updateStatus(OledCareExtension.STATUS.ERROR, error);
                }

                enableTimer.addLabels({ status: 'error', phase: 'async_init_failed' });
                enableTimer.stop();
            });
            
            this.#log('OLED Care extension enabled');
        } catch (error) {
            // Stop the timer with error label
            enableTimer.addLabels({ error: true, phase: 'enable_failed' });
            enableTimer.stop();
            
            this.#logError('Error enabling extension', error);
            this.#hasErrors = true;
            this.#status = OledCareExtension.STATUS.ERROR;
            
            // Register the error
            errorRegistry.registerError(error, 'extension_enable');
            
            // Try to clean up anything that was initialized
            this.disable();
        }
    }

    /**
     * Initialize all extension components asynchronously
     * @private
     * @returns {Promise<void>}
     */
    async #initializeComponentsAsync() {
        // Start a timer for initialization
        const initTimer = metrics.startTimer('component_initialization');
        
        try {
            // Get component initialization order based on dependencies
            const componentsInOrder = this.#getComponentInitOrder();
            
            // Create initialization promises for each component
            const initPromises = componentsInOrder.map(compKey => {
                const component = OledCareExtension.COMPONENTS[compKey];
                return this.#initComponent(component).then(instance => {
                    // Store in the components map
                    this.#components.set(compKey, instance);
                    return instance;
                });
            });
            
            // Create a timeout promise using AbortController
            const timeoutController = new AbortController();
            const timeoutPromise = new Promise((_, reject) => {
                let timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, OledCareExtension.INIT_TIMEOUT, () => {
                    timeoutId = null;
                    reject(new ComponentInitError('All Components', {
                        cause: new Error('Component initialization timeout'),
                        context: 'initialization',
                        level: ExtensionError.ERROR_LEVELS.CRITICAL
                    }));
                    return GLib.SOURCE_REMOVE;
                });

                // Remove the timeout when initialization finishes or the
                // extension is disabled, whichever comes first
                const cancel = () => {
                    removeSource(timeoutId);
                    timeoutId = null;
                };
                timeoutController.signal.addEventListener('abort', cancel);
                this.#abortController.signal.addEventListener('abort', cancel);
            });
            
            // Wait for all components to initialize or timeout
            try {
                // Use Promise.race for whichever completes first
                await Promise.race([
                    Promise.allSettled(initPromises),
                    timeoutPromise
                ]);
                
                // If we get here, cancel the timeout
                timeoutController.abort();
                
                // Check if any component failed to initialize
                const failedComponents = [];
                for (const [compKey, component] of Object.entries(OledCareExtension.COMPONENTS)) {
                    if (!this.#components.get(compKey)) {
                        failedComponents.push(compKey);
                    }
                }
                
                if (failedComponents.length > 0) {
                    throw new ComponentInitError(`Components: ${failedComponents.join(', ')}`, {
                        context: 'initialization',
                        level: ExtensionError.ERROR_LEVELS.ERROR,
                        metadata: { failedComponents }
                    });
                }
                
                // All components initialized successfully
                initTimer.addLabels({ success: true });
                initTimer.stop();
                
                return this.#components;
            } catch (error) {
                // Stop the initialization timer with error label
                initTimer.addLabels({ error: true });
                initTimer.stop();
                
                // Clean up timeout
                timeoutController.abort();
                
                // Register and propagate the error
                errorRegistry.registerError(error, 'component_initialization');
                throw error;
            }
        } catch (error) {
            // If there's an error outside the initialization process
            initTimer.addLabels({ error: true, phase: 'pre_initialization' });
            initTimer.stop();
            
            errorRegistry.registerError(error, 'component_initialization_setup');
            throw error;
        }
    }
    
    /**
     * Initialize a component with its dependencies
     * @param {object} component - Component configuration
     * @returns {Promise<object>} Initialized component instance
     * @private
     */
    async #initComponent(component) {
        // Check if we already have a promise for this component
        if (this.#initPromises.has(component.name)) {
            return this.#initPromises.get(component.name);
        }
        
        // Start a timer for this component's initialization
        const timer = metrics.startTimer('component_init', { component: component.name });
        
        // Create initialization promise
        const initPromise = (async () => {
            try {
                this.#log(`Initializing component: ${component.name}`);
                
                // Wait for dependencies to be initialized first
                let deps = [];
                if (component.dependencies.length > 0) {
                    const depPromises = component.dependencies.map(depKey => {
                        const depComponent = OledCareExtension.COMPONENTS[depKey];
                        return this.#initComponent(depComponent);
                    });

                    deps = await Promise.all(depPromises);
                }
                
                const instance = deps.length > 0 
                    ? new component.class(this.#settings, ...deps)
                    : new component.class(this.#settings);
                
                // Hook up events for the component if it has them
                if (typeof instance.on === 'function') {
                    instance.on('error', error => {
                        errorRegistry.registerError(error, component.name);
                    });
                }
                
                // Check if component should be enabled based on settings
                if (component.settingsKey && this.#settings) {
                    const enabled = this.#settings.get_boolean(component.settingsKey);
                    if (enabled && typeof instance.enable === 'function') {
                        instance.enable();
                    }
                }
                
                // Stop the timer with success label
                timer.addLabels({ success: true });
                timer.stop();
                
                this.#log(`Component initialized successfully: ${component.name}`);
                return instance;
            } catch (error) {
                // Stop the timer with error label
                timer.addLabels({ error: true });
                timer.stop();
                
                // Register the error
                const componentError = error instanceof ComponentInitError 
                    ? error 
                    : new ComponentInitError(component.name, {
                        cause: error,
                        context: 'initialization',
                        level: ExtensionError.ERROR_LEVELS.ERROR
                    });
                
                errorRegistry.registerError(componentError, 'component_initialization');
                this.#logError(`Failed to initialize component: ${component.name}`, error);
                
                // Remove the promise so we can try again if needed
                this.#initPromises.delete(component.name);
                
                throw componentError;
            }
        })();
        
        // Store the promise for future use
        this.#initPromises.set(component.name, initPromise);
        
        return initPromise;
    }
    
    /**
     * Get the initialization order for components based on dependencies
     * @returns {Array<string>} Component keys in initialization order
     * @private
     */
    #getComponentInitOrder() {
        const components = Object.keys(OledCareExtension.COMPONENTS);
        const order = [];
        const visited = new Set();
        const visiting = new Set();
        
        // Topological sort to resolve dependencies
        const visit = (key) => {
            if (visited.has(key)) return;
            if (visiting.has(key)) {
                throw new Error(`Circular dependency detected for component: ${key}`);
            }
            
            visiting.add(key);
            
            const component = OledCareExtension.COMPONENTS[key];
            for (const dep of component.dependencies) {
                visit(dep);
            }
            
            visiting.delete(key);
            visited.add(key);
            order.push(key);
        };
        
        // Visit all components to establish initialization order
        for (const key of components) {
            try {
                visit(key);
            } catch (error) {
                this.#logError(`Error determining component initialization order: ${error.message}`);
                
                // Register the error
                errorRegistry.registerError(error, 'component_init_order');
                
                // Fall back to default order if there's an error
                return components;
            }
        }
        
        return order;
    }
    
    /**
     * Create and add the panel indicator
     * @private
     */
    #createIndicator() {
        try {
            // Create the indicator, passing extension dir for icon loading
            this.#indicator = new Indicator(this.#settings, {
                displayManager: this.#displayManager,
                pixelShift: this.#pixelShift,
                pixelRefresh: this.#pixelRefresh,
                dimming: this.#dimming,
                openPreferences: () => {
                    // Extension.openPreferences() returns nothing on GNOME 50;
                    // wrap defensively in case a future version returns a Promise.
                    try {
                        const result = this.openPreferences();
                        result?.catch?.(e => this.#logError('Error opening preferences', e));
                    } catch (e) {
                        this.#logError('Error opening preferences', e);
                    }
                },
                extensionDir: this.dir
            });
            
            // Set initial status
            this.#indicator.updateStatus(this.#status);
            
            // Add the indicator to the panel. addToStatusArea() always shows
            // it, so apply the user's choice afterwards.
            Main.panel.addToStatusArea(OledCareExtension.EXTENSION_ID, this.#indicator);
            this.#applyIndicatorVisibility();
            
            // Note: Indicator extends PanelMenu.Button (not EventEmitter),
            // so event-based communication is handled via GSettings signals instead.
        } catch (error) {
            this.#logError('Error creating indicator', error);
            
            // Register the error
            errorRegistry.registerError(error, 'indicator_creation');
        }
    }
    
    /**
     * Handle settings changes
     * @param {Gio.Settings} [settings] - Settings object
     * @param {string} [key] - Changed setting key
     * @private
     */
    #onSettingsChanged(settings, key) {
        try {
            const timer = metrics.startTimer('settings_changed', { key });
            
            // If specific key changed
            if (key) {
                this.#handleSpecificSetting(key);
            } else {
                // Apply all settings
                this.#applyAllSettings();
            }
            
            // Stop the timer
            timer.stop();
        } catch (error) {
            this.#logError(`Error applying settings change for key: ${key}`, error);
            
            // Register the error
            errorRegistry.registerError(
                new SettingsError(`Failed to apply setting: ${key}`, key, {
                    cause: error,
                    context: 'settings_changed'
                }), 
                'settings_changed'
            );
        }
    }
    
    /**
     * Handle a specific setting change
     * @param {string} key - The setting key that changed
     * @private
     */
    #handleSpecificSetting(key) {
        if (!this.#settings) return;
        
        // Check for debug mode setting
        if (key === OledCareExtension.DEBUG_MODE_KEY) {
            this.#debugMode = this.#settings.get_boolean(key);
            metrics.setEnabled(this.#debugMode);

            if (this.#debugMode) {
                metrics.startFrameWatching();
            } else {
                metrics.stopFrameWatching();
            }

            return;
        }

        // Handle panel icon visibility
        if (key === 'show-indicator') {
            this.#applyIndicatorVisibility();
            return;
        }

        // Handle true black background toggle
        if (key === 'true-black-background') {
            const enabled = this.#settings.get_boolean(key);
            if (enabled) {
                this.#enableTrueBlackBackground();
            } else {
                this.#restoreBackground();
            }
            return;
        }

        // Handle autohide top panel toggle
        if (key === 'autohide-top-panel') {
            const enabled = this.#settings.get_boolean(key);
            if (enabled) {
                this.#hideTopPanel();
            } else {
                this.#showTopPanel();
            }
            return;
        }

        // Handle unfocus dim toggle
        if (key === 'unfocus-dim-enabled') {
            const enabled = this.#settings.get_boolean(key);
            if (enabled) {
                this.#enableUnfocusDim();
            } else {
                this.#disableUnfocusDim();
            }
            return;
        }

        // Handle unfocus dim level change
        if (key === 'unfocus-dim-level') {
            if (this.#unfocusDimEnabled) {
                this.#updateUnfocusDimLevel();
            }
            return;
        }

        // Handle autohide dash toggle
        if (key === 'autohide-dash') {
            const enabled = this.#settings.get_boolean(key);
            if (enabled) {
                this.#hideDash();
            } else {
                this.#showDash();
            }
            return;
        }
        
        // Find component for this setting
        for (const [compKey, component] of Object.entries(OledCareExtension.COMPONENTS)) {
            if (component.settingsKey === key) {
                const enabled = this.#settings.get_boolean(key);
                const instance = this.#components.get(compKey);
                
                if (!instance) {
                    this.#log(`Component ${component.name} not available for setting: ${key}`);
                    continue;
                }
                
                if (enabled) {
                    if (typeof instance.enable === 'function') {
                        instance.enable();
                    }
                } else {
                    if (typeof instance.disable === 'function') {
                        instance.disable();
                    }
                }
                
                if (this.#indicator) {
                    this.#indicator.updateComponentStatus(compKey, enabled);
                }
                
                this.#log(`Applied setting ${key}=${enabled} to ${component.name}`);
                break;
            }
        }
    }
    
    /**
     * Apply all settings at once
     * @private
     */
    #applyAllSettings() {
        if (!this.#settings) return;
        
        // Update debug mode
        this.#debugMode = this.#settings.get_boolean(OledCareExtension.DEBUG_MODE_KEY);
        metrics.setEnabled(this.#debugMode);
        
        // Apply settings to each component
        for (const [compKey, component] of Object.entries(OledCareExtension.COMPONENTS)) {
            if (!component.settingsKey) continue;

            const instance = this.#components.get(compKey);
            if (!instance) continue;
            
            const enabled = this.#settings.get_boolean(component.settingsKey);
            
            if (enabled) {
                if (typeof instance.enable === 'function') {
                    instance.enable();
                }
            } else {
                if (typeof instance.disable === 'function') {
                    instance.disable();
                }
            }
            
            if (this.#indicator) {
                this.#indicator.updateComponentStatus(compKey, enabled);
            }
        }
        
        // Apply true black background if enabled
        if (this.#settings.get_boolean('true-black-background')) {
            this.#enableTrueBlackBackground();
        }

        // Apply unfocus dim settings
        if (this.#settings.get_boolean('unfocus-dim-enabled')) {
            this.#enableUnfocusDim();
        } else {
            this.#disableUnfocusDim();
        }

        // Put back other extensions' settings left changed by a previous
        // session that ended without turning auto-hide off (crash, logout)
        this.#restoreStaleAutohideBackups();

        // Apply autohide settings
        if (this.#settings.get_boolean('autohide-top-panel')) {
            this.#hideTopPanel();
        } else {
            this.#showTopPanel();
        }

        if (this.#settings.get_boolean('autohide-dash')) {
            this.#hideDash();
        } else {
            this.#showDash();
        }

        this.#log('Applied all settings');
    }

    /**
     * Show or hide the panel icon. Only its panel container is hidden: the
     * indicator also owns the feature components, which must keep running.
     * @private
     */
    #applyIndicatorVisibility() {
        const container = this.#indicator?.container;
        if (!container || !this.#settings) return;
        const show = this.#settings.get_boolean('show-indicator');
        if (!show)
            this.#indicator.menu?.close?.();
        container.visible = show;
        this.#log(`Panel icon ${show ? 'shown' : 'hidden'}`);
    }

    /**
     * Enable true black background by saving current settings and applying solid black
     * @private
     */
    #enableTrueBlackBackground() {
        try {
            if (!this.#bgSettings) {
                this.#bgSettings = new Gio.Settings({ schema: 'org.gnome.desktop.background' });
            }

            // Save current background settings (only if we haven't already)
            const savedJson = this.#settings.get_string('true-black-saved-background');
            if (!savedJson) {
                const backup = {
                    'picture-uri': this.#bgSettings.get_string('picture-uri'),
                    'picture-uri-dark': this.#bgSettings.get_string('picture-uri-dark'),
                    'picture-options': this.#bgSettings.get_string('picture-options'),
                    'primary-color': this.#bgSettings.get_string('primary-color'),
                    'secondary-color': this.#bgSettings.get_string('secondary-color'),
                    'color-shading-type': this.#bgSettings.get_string('color-shading-type'),
                };
                this.#settings.set_string('true-black-saved-background', JSON.stringify(backup));
                this.#log('Saved background settings backup');
            }

            // Apply true black
            this.#bgSettings.set_string('picture-options', 'none');
            this.#bgSettings.set_string('primary-color', '#000000');
            this.#bgSettings.set_string('secondary-color', '#000000');
            this.#bgSettings.set_string('color-shading-type', 'solid');
            this.#log('Applied true black background');
        } catch (error) {
            this.#logError('Failed to apply true black background', error);
        }
    }

    /**
     * Restore the original background settings
     * @private
     */
    #restoreBackground() {
        try {
            if (!this.#bgSettings) {
                this.#bgSettings = new Gio.Settings({ schema: 'org.gnome.desktop.background' });
            }

            const savedJson = this.#settings.get_string('true-black-saved-background');
            if (!savedJson) {
                this.#log('No saved background settings to restore');
                return;
            }

            const backup = JSON.parse(savedJson);
            for (const [key, value] of Object.entries(backup)) {
                this.#bgSettings.set_string(key, value);
            }

            // Clear the saved backup
            this.#settings.set_string('true-black-saved-background', '');
            this.#log('Restored background settings');
        } catch (error) {
            this.#logError('Failed to restore background', error);
        }
    }

    /**
     * Enable auto-hide for the top panel.
     * Panel slides out, moving the mouse to the top edge brings it back.
     * @private
     */
    #hideTopPanel() {
        if (this.#panelHidden || this.#dtpAutohide) return;
        this.#watchOtherExtensions();

        // Dash to Panel moves the shell's panel (often to the bottom) and has
        // its own edge-aware auto-hide ("intellihide"). Use that instead of
        // collapsing the panel box, which Dash to Panel now owns.
        if (this.#isExtensionActive(DASH_TO_PANEL_UUID)) {
            this.#enableDashToPanelAutohide();
            return;
        }

        try {
            const panel = Main.panel;
            if (!panel) return;

            // Save original height for restoration
            if (this.#savedPanelHeight < 0) {
                this.#savedPanelHeight = panel.height;
            }

            this.#panelHidden = true;

            // While auto-hidden, the panel overlays windows instead of
            // reserving space; otherwise every reveal and re-hide would
            // change the work area, resizing maximized windows and
            // rearranging desktop icons each time.
            this.#setPanelReservesSpace(false);

            // Set up a pressure barrier at the top edge so mouse hover reveals the panel
            this.#setupPanelBarrier();

            // Connect to panel enter/leave for auto-show/hide. IDs are kept so
            // they can be disconnected; otherwise every toggle stacks handlers.
            this.#disconnectPanelSignals();
            this.#panelSignalIds.push(
                [panel, panel.connect('enter-event', () => {
                    this.#cancelPanelHideTimeout();
                    return Clutter.EVENT_PROPAGATE;
                })],
                [panel, panel.connect('leave-event', () => {
                    this.#schedulePanelHide();
                    return Clutter.EVENT_PROPAGATE;
                })],
                // The barrier is tied to the primary monitor geometry
                [Main.layoutManager, Main.layoutManager.connect('monitors-changed', () => {
                    if (this.#panelHidden)
                        this.#setupPanelBarrier();
                })]
            );

            // Initially hide
            this.#panelSlideOut();
            this.#log('Top panel auto-hide enabled');
        } catch (error) {
            this.#logError('Failed to enable panel auto-hide', error);
        }
    }

    /**
     * Disable auto-hide, permanently show the top panel
     * @private
     */
    #showTopPanel({keepExternal = false} = {}) {
        if (this.#dtpAutohide) {
            this.#dtpAutohide = false;
            if (!keepExternal)
                this.#restoreBackup('dashToPanel', DASH_TO_PANEL_SCHEMA);
            this.#log('Dash to Panel auto-hide released');
        }
        if (this.#panelHidden)
            this.#releaseNativePanelAutohide();
        if (!keepExternal)
            this.#unwatchOtherExtensionsIfIdle();
    }

    /**
     * Undo the shell-panel auto-hide (barrier, slide, collapsed panel box)
     * @private
     */
    #releaseNativePanelAutohide() {
        try {
            this.#cancelPanelHideTimeout();
            this.#cancelPanelShowTimeout();
            this.#destroyPanelBarrier();
            this.#disconnectPanelSignals();

            const panel = Main.panel;
            if (panel) {
                panel.remove_all_transitions();
                panel.translation_y = 0;
                panel.reactive = true;
            }

            // Restore the panel box to its natural height and let it reserve
            // its space again
            Main.layoutManager.panelBox.set_height(-1);
            this.#setPanelReservesSpace(true);
            this.#savedPanelHeight = -1;

            this.#panelHidden = false;
            this.#log('Top panel shown');
        } catch (error) {
            this.#logError('Failed to show top panel', error);
        }
    }

    /**
     * Set whether the shell's panel box reserves screen space (a strut), by
     * changing the layout manager's tracking entry for it. Only undoes a
     * change made here, and leaves the entry alone if the panel box is no
     * longer tracked with it (e.g. Dash to Panel has taken it over).
     * @param {boolean} reserve - whether the panel should reserve space
     * @private
     */
    #setPanelReservesSpace(reserve) {
        try {
            const layout = Main.layoutManager;
            const index = layout._findActor?.(layout.panelBox) ?? -1;
            const data = index >= 0 ? layout._trackedActors[index] : null;
            if (!reserve) {
                if (data?.affectsStruts) {
                    data.affectsStruts = false;
                    this.#panelStrutsRemoved = true;
                    layout._queueUpdateRegions();
                }
            } else if (this.#panelStrutsRemoved) {
                if (data && !data.affectsStruts) {
                    data.affectsStruts = true;
                    layout._queueUpdateRegions();
                }
                this.#panelStrutsRemoved = false;
            }
        } catch (error) {
            this.#logError('Failed to change panel space reservation', error);
        }
    }

    /**
     * Slide the panel off-screen (upward)
     * @private
     */
    #panelSlideOut() {
        const panel = Main.panel;
        if (!panel) return;

        const panelHeight = this.#savedPanelHeight > 0 ? this.#savedPanelHeight : panel.height;

        // The panel is a child of the St.BoxLayout panelBox, which overrides its
        // `y`, so animate translation_y instead (applied after layout).
        panel.remove_all_transitions();
        panel.ease({
            translation_y: -panelHeight,
            duration: 200,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                // Collapse the panel box so windows use the full screen,
                // unless auto-hide was turned off or the panel re-revealed meanwhile
                if (this.#panelHidden && panel.translation_y < 0)
                    Main.layoutManager.panelBox.set_height(0);
            },
        });
    }

    /**
     * Slide the panel back on-screen
     * @private
     */
    #panelSlideIn() {
        const panel = Main.panel;
        if (!panel) return;

        const panelHeight = this.#savedPanelHeight > 0 ? this.#savedPanelHeight : panel.height;
        Main.layoutManager.panelBox.set_height(panelHeight);

        panel.remove_all_transitions();
        panel.ease({
            translation_y: 0,
            duration: 200,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    /**
     * Create a pressure barrier at the top screen edge to trigger panel reveal
     * @private
     */
    #setupPanelBarrier() {
        this.#destroyPanelBarrier();

        // Create a Meta.Barrier along the top edge
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor) return;

        // GNOME 47+ barriers are created against the backend, not the display
        this.#panelBarrier = new Meta.Barrier({
            backend: global.backend,
            x1: monitor.x,
            y1: monitor.y,
            x2: monitor.x + monitor.width,
            y2: monitor.y,
            directions: Meta.BarrierDirection.POSITIVE_Y,
        });

        // Use the shell's PressureBarrier helper for hot-edge detection
        this.#panelPressure = new PressureBarrier(
            100,    // threshold (pressure units)
            1000,   // timeout (ms)
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW
        );

        this.#panelPressure.addBarrier(this.#panelBarrier);
        this.#panelPressure.connect('trigger', () => {
            this.#cancelPanelShowTimeout();
            this.#panelSlideIn();
            // Auto-hide again after the mouse leaves
            this.#schedulePanelHide();
        });
    }

    /**
     * Clean up the pressure barrier
     * @private
     */
    #destroyPanelBarrier() {
        if (this.#panelPressure) {
            if (this.#panelBarrier) {
                this.#panelPressure.removeBarrier(this.#panelBarrier);
            }
            this.#panelPressure.destroy?.();
            this.#panelPressure = null;
        }
        if (this.#panelBarrier) {
            this.#panelBarrier.destroy();
            this.#panelBarrier = null;
        }
    }

    /**
     * Schedule the panel to hide after a delay
     * @private
     */
    #schedulePanelHide() {
        this.#cancelPanelHideTimeout();
        if (!this.#panelHidden) return;

        this.#panelHideTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            this.#panelHideTimeoutId = null;

            // Only hide if cursor isn't on the panel (panel sits on the primary monitor)
            const [, pointerY] = global.get_pointer();
            const panelHeight = this.#savedPanelHeight > 0 ? this.#savedPanelHeight : Main.panel.height;
            const panelTop = Main.layoutManager.primaryMonitor?.y ?? 0;
            if (pointerY > panelTop + panelHeight) {
                this.#panelSlideOut();
            } else {
                // Cursor still on panel, reschedule
                this.#schedulePanelHide();
            }

            return GLib.SOURCE_REMOVE;
        });
    }

    #cancelPanelHideTimeout() {
        removeSource(this.#panelHideTimeoutId);
        this.#panelHideTimeoutId = null;
    }

    #cancelPanelShowTimeout() {
        removeSource(this.#panelShowTimeoutId);
        this.#panelShowTimeoutId = null;
    }

    /**
     * Disconnect panel/layout signals used by auto-hide
     * @private
     */
    #disconnectPanelSignals() {
        for (const [obj, id] of this.#panelSignalIds) {
            try {
                obj.disconnect(id);
            } catch {
                // Object already gone
            }
        }
        this.#panelSignalIds = [];
    }

    /**
     * Hide the dash/dock to reduce OLED wear
     * @private
     */
    #hideDash() {
        if (this.#dashHidden) return;
        try {
            this.#dashHidden = true;
            this.#watchOtherExtensions();

            // Hide the overview dash, unless something else (Dash to Panel,
            // Ubuntu Dock) already hid it; then it is not ours to show again.
            const dash = Main.overview?.dash;
            if (dash?.visible) {
                dash.hide();
                this.#overviewDashHiddenByUs = true;
            }

            this.#applyDockAutohide();
            this.#log('Dash hidden');
        } catch (error) {
            this.#logError('Failed to hide dash', error);
        }
    }

    /**
     * Make Ubuntu Dock / Dash to Dock auto-hide, if one is running. Their
     * settings are only touched while the dock is actually enabled.
     * @private
     */
    #applyDockAutohide() {
        if (!this.#dashHidden || !DOCK_UUIDS.some(uuid => this.#isExtensionActive(uuid)))
            return;
        const dock = this.#lookupSettings(DOCK_SCHEMA);
        if (!dock) return;

        const backup = this.#loadAutohideBackups();
        backup.dock ??= {
            'dock-fixed': dock.get_boolean('dock-fixed'),
            'autohide': dock.get_boolean('autohide'),
            'intellihide-mode': dock.get_string('intellihide-mode'),
        };
        this.#saveAutohideBackups(backup);

        dock.set_boolean('dock-fixed', false);
        dock.set_boolean('autohide', true);
        // intellihide-mode is an enum key; ALL_WINDOWS is the most aggressive hide
        dock.set_string('intellihide-mode', 'ALL_WINDOWS');
        this.#log('Dock auto-hide applied');
    }

    /**
     * Show the dash/dock
     * @private
     */
    #showDash() {
        if (!this.#dashHidden) {
            this.#unwatchOtherExtensionsIfIdle();
            return;
        }
        try {
            if (this.#overviewDashHiddenByUs)
                Main.overview?.dash?.show();
            this.#overviewDashHiddenByUs = false;

            // Restore the user's previous Ubuntu Dock / Dash to Dock values
            this.#restoreBackup('dock', DOCK_SCHEMA);

            this.#dashHidden = false;
            this.#unwatchOtherExtensionsIfIdle();
            this.#log('Dash shown');
        } catch (error) {
            this.#logError('Failed to show dash', error);
        }
    }

    /**
     * Switch Dash to Panel to always auto-hide, remembering the user's value
     * @private
     */
    #enableDashToPanelAutohide() {
        const dtp = this.#lookupSettings(DASH_TO_PANEL_SCHEMA, DASH_TO_PANEL_UUID);
        if (!dtp) {
            this.#log('Dash to Panel settings not found; panel auto-hide unavailable');
            return;
        }
        const backup = this.#loadAutohideBackups();
        backup.dashToPanel ??= {
            'intellihide': dtp.get_boolean('intellihide'),
            'intellihide-hide-from-windows': dtp.get_boolean('intellihide-hide-from-windows'),
            'intellihide-hide-from-monitor-windows': dtp.get_boolean('intellihide-hide-from-monitor-windows'),
            'intellihide-only-secondary': dtp.get_boolean('intellihide-only-secondary'),
        };
        this.#saveAutohideBackups(backup);

        // Hide whenever the pointer is not on the panel, not only when a
        // window overlaps it (the point is to keep it off the screen), and
        // on every monitor including the primary one.
        dtp.set_boolean('intellihide-hide-from-windows', false);
        dtp.set_boolean('intellihide-hide-from-monitor-windows', false);
        dtp.set_boolean('intellihide-only-secondary', false);
        dtp.set_boolean('intellihide', true);
        this.#dtpAutohide = true;
        this.#log('Top panel auto-hide delegated to Dash to Panel');
    }

    /**
     * @param {string} uuid - extension UUID
     * @returns {boolean} whether that extension is enabled and running
     * @private
     */
    #isExtensionActive(uuid) {
        return Main.extensionManager.lookup(uuid)?.state === ExtensionState.ACTIVE;
    }

    /**
     * Get another extension's GSettings, from the system schemas or from
     * that extension's own schemas directory
     * @param {string} schemaId - schema id
     * @param {string} [uuid] - extension that may ship the schema
     * @returns {Gio.Settings|null}
     * @private
     */
    #lookupSettings(schemaId, uuid = null) {
        try {
            let schema = Gio.SettingsSchemaSource.get_default()?.lookup(schemaId, true);
            const dir = uuid ? Main.extensionManager.lookup(uuid)?.dir?.get_child('schemas') : null;
            if (!schema && dir?.query_exists(null)) {
                const source = Gio.SettingsSchemaSource.new_from_directory(
                    dir.get_path(), Gio.SettingsSchemaSource.get_default(), false);
                schema = source.lookup(schemaId, false);
            }
            if (schema)
                return new Gio.Settings({settings_schema: schema});
        } catch (error) {
            this.#log(`Settings ${schemaId} unavailable: ${error.message}`);
        }
        return null;
    }

    #loadAutohideBackups() {
        try {
            return JSON.parse(this.#settings?.get_string(AUTOHIDE_BACKUP_KEY) || '{}');
        } catch {
            return {};
        }
    }

    #saveAutohideBackups(backup) {
        this.#settings?.set_string(AUTOHIDE_BACKUP_KEY,
            Object.keys(backup).length ? JSON.stringify(backup) : '');
    }

    /**
     * Write back the saved original values of another extension's settings
     * @param {string} name - backup entry ('dock' or 'dashToPanel')
     * @param {string} schemaId - schema the values belong to
     * @private
     */
    #restoreBackup(name, schemaId) {
        const backup = this.#loadAutohideBackups();
        if (!backup[name]) return;
        const uuid = name === 'dashToPanel' ? DASH_TO_PANEL_UUID : null;
        const settings = this.#lookupSettings(schemaId, uuid);
        if (settings) {
            for (const [key, value] of Object.entries(backup[name])) {
                if (typeof value === 'boolean')
                    settings.set_boolean(key, value);
                else
                    settings.set_string(key, value);
            }
            this.#log(`Restored ${name} settings`);
        }
        delete backup[name];
        this.#saveAutohideBackups(backup);
    }

    #restoreStaleAutohideBackups() {
        if (!this.#settings.get_boolean('autohide-top-panel'))
            this.#restoreBackup('dashToPanel', DASH_TO_PANEL_SCHEMA);
        if (!this.#settings.get_boolean('autohide-dash'))
            this.#restoreBackup('dock', DOCK_SCHEMA);
    }

    /**
     * Follow Dash to Panel / dock extensions being enabled or disabled while
     * auto-hide is on (they are also disabled on the lock screen), so the
     * right auto-hide method is always in use.
     * @private
     */
    /**
     * Keep turning OLED Care off from restarting other extensions.
     *
     * When an extension is turned off, GNOME first turns off every extension
     * that was enabled after it, then turns them back on in the same order
     * without marking them as off. OLED Care is enabled first at login
     * because it is the only one that also runs on the lock screen, so
     * turning it off restarted all of them: Dash to Panel, ArcMenu, the
     * desktop icons... ArcMenu crashes when it is restarted before Dash to
     * Panel this way, leaving the Super key grabbed until the next login.
     *
     * GNOME announces DEACTIVATING just before it works out which extensions
     * come after the one being turned off, so moving OLED Care to the end of
     * the order at that moment leaves nothing to restart. Nothing else about
     * the order changes, so the lock screen still keeps OLED Care first and
     * never restarts it.
     */
    #guardExtensionOrder() {
        const manager = Main.extensionManager;
        if (this.#orderGuardId !== null || !manager?.connect) return;
        this.#orderGuardId = manager.connect('extension-state-changed', (_mgr, ext) => {
            if (ext?.uuid !== this.uuid || ext.state !== ExtensionState.DEACTIVATING) return;
            const order = manager._extensionOrder;
            if (!Array.isArray(order)) return;
            const index = order.indexOf(this.uuid);
            if (index === -1 || index === order.length - 1) return;
            order.splice(index, 1);
            order.push(this.uuid);
            this.#log('Moved to the end of the extension order so turning it off restarts no other extension');
        });
    }

    #unguardExtensionOrder() {
        if (this.#orderGuardId === null) return;
        Main.extensionManager?.disconnect(this.#orderGuardId);
        this.#orderGuardId = null;
    }

    #watchOtherExtensions() {
        if (this.#extensionStateId !== null) return;
        this.#extensionStateId = Main.extensionManager.connect('extension-state-changed', (_mgr, ext) => {
            if (ext.uuid !== DASH_TO_PANEL_UUID && !DOCK_UUIDS.includes(ext.uuid))
                return;
            // The shell announces DEACTIVATING/ACTIVATING before it runs the
            // other extension's disable()/enable(); act once that is done.
            if (ext.state === ExtensionState.DEACTIVATING || ext.state === ExtensionState.ACTIVATING)
                return;
            removeSource(this.#extensionSwitchId);
            this.#extensionSwitchId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this.#extensionSwitchId = null;
                this.#onOtherExtensionChanged();
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    #onOtherExtensionChanged() {
        if (!this.#settings) return;
        const wantDtp = this.#isExtensionActive(DASH_TO_PANEL_UUID);
        if ((this.#panelHidden && wantDtp) || (this.#dtpAutohide && !wantDtp)) {
            // Keep Dash to Panel's setting while switching methods; it is
            // restored when auto-hide is turned off
            this.#showTopPanel({keepExternal: true});
            this.#hideTopPanel();
        }
        this.#applyDockAutohide();
    }

    #unwatchOtherExtensionsIfIdle() {
        if (this.#extensionStateId === null || this.#panelHidden || this.#dtpAutohide || this.#dashHidden)
            return;
        Main.extensionManager.disconnect(this.#extensionStateId);
        this.#extensionStateId = null;
        removeSource(this.#extensionSwitchId);
        this.#extensionSwitchId = null;
    }

    /**
     * Enable unfocused window dimming
     * @private
     */
    #enableUnfocusDim() {
        if (this.#unfocusDimEnabled) return;
        try {
            this.#unfocusDimEnabled = true;

            // Connect to focus-window changes
            this.#focusWindowId = global.display.connect('notify::focus-window', () => {
                this.#onFocusWindowChanged();
            });

            // A new window can map without taking focus (Wayland focus-stealing
            // prevention), in which case focus-window never changes. Re-evaluate
            // whenever a window is mapped so it gets dimmed too.
            this.#windowCreatedId = global.window_manager.connect('map', () => {
                // Defer until the shell has finished its own map handling
                global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
                    this.#onFocusWindowChanged();
                    return GLib.SOURCE_REMOVE;
                });
            });

            // Apply to current windows
            this.#onFocusWindowChanged();
            this.#log('Unfocus dim enabled');
        } catch (error) {
            this.#logError('Failed to enable unfocus dim', error);
        }
    }

    /**
     * Disable unfocused window dimming and remove all effects
     * @private
     */
    #disableUnfocusDim() {
        if (!this.#unfocusDimEnabled) return;
        try {
            if (this.#focusWindowId !== null) {
                global.display.disconnect(this.#focusWindowId);
                this.#focusWindowId = null;
            }
            if (this.#windowCreatedId !== null) {
                global.window_manager.disconnect(this.#windowCreatedId);
                this.#windowCreatedId = null;
            }

            // Remove our named effect from every window actor that has it
            for (const actor of global.get_window_actors()) {
                const effect = actor.get_effect(UNFOCUS_DIM_EFFECT_NAME);
                if (effect)
                    actor.remove_effect(effect);
            }

            this.#unfocusDimEnabled = false;
            this.#log('Unfocus dim disabled');
        } catch (error) {
            this.#logError('Failed to disable unfocus dim', error);
        }
    }

    /**
     * Current unfocused-window brightness offset (-0.4 .. 0.0)
     * @returns {number}
     * @private
     */
    #unfocusBrightness() {
        const dimLevel = this.#settings?.get_int('unfocus-dim-level') ?? 15;
        return -(dimLevel / 100);
    }

    /**
     * Handle focus window change - dim unfocused, undim focused.
     * Effects are looked up by name on the actors themselves, so closed
     * windows never leave stale references behind.
     * @private
     */
    #onFocusWindowChanged() {
        if (!this.#unfocusDimEnabled) return;

        const focusWindow = global.display.focus_window;
        const brightness = this.#unfocusBrightness();

        for (const actor of global.get_window_actors()) {
            const metaWindow = actor.get_meta_window();
            if (!metaWindow) continue;

            // Only dim normal application windows (not docks, panels, dialogs of the shell)
            if (metaWindow.get_window_type() !== Meta.WindowType.NORMAL) continue;

            const existingEffect = actor.get_effect(UNFOCUS_DIM_EFFECT_NAME);

            if (metaWindow === focusWindow) {
                if (existingEffect)
                    actor.remove_effect(existingEffect);
            } else if (existingEffect) {
                existingEffect.set_brightness_full(brightness, brightness, brightness);
            } else {
                const effect = new Clutter.BrightnessContrastEffect();
                effect.set_brightness_full(brightness, brightness, brightness);
                actor.add_effect_with_name(UNFOCUS_DIM_EFFECT_NAME, effect);
            }
        }
    }

    /**
     * Update dim level on all currently dimmed windows
     * @private
     */
    #updateUnfocusDimLevel() {
        const brightness = this.#unfocusBrightness();
        for (const actor of global.get_window_actors()) {
            actor.get_effect(UNFOCUS_DIM_EFFECT_NAME)
                ?.set_brightness_full(brightness, brightness, brightness);
        }
    }

    /**
     * Disable the extension
     */
    disable() {
        try {
            // Start a performance timer
            const disableTimer = metrics.startTimer('extension_disable');
            
            this.#log('Disabling OLED Care extension');
            this.#status = OledCareExtension.STATUS.DISABLED;

            this.#unguardExtensionOrder();

            // Invalidate any in-flight async initialization from enable()
            this.#enableGeneration++;

            // Restore background if true black was active
            if (this.#settings?.get_boolean('true-black-background')) {
                this.#restoreBackground();
            }
            this.#bgSettings = null;

            // Restore panel and dash if hidden
            this.#showTopPanel();
            this.#showDash();

            // Remove unfocus dimming
            this.#disableUnfocusDim();

            // Disconnect error listener
            if (this.#errorListenerId) {
                errorRegistry.removeErrorListener(this.#errorListenerId);
                this.#errorListenerId = null;
            }
            
            // Remove metrics callback
            if (this.#metricsCallbackId) {
                metrics.removeCallback(this.#metricsCallbackId);
                this.#metricsCallbackId = null;
            }
            
            // Stop frame watching
            metrics.stopFrameWatching();
            
            // Disable components in reverse order of initialization
            const componentOrder = this.#getComponentInitOrder().reverse();
            
            for (const compKey of componentOrder) {
                const component = OledCareExtension.COMPONENTS[compKey];
                const instance = this.#components.get(compKey);

                if (instance) {
                    try {
                        // Call disable on the component if it has that method
                        if (typeof instance.disable === 'function') {
                            instance.disable();
                        }

                        // Call destroy if available
                        if (typeof instance.destroy === 'function') {
                            instance.destroy();
                        }

                        // Remove reference from the Map
                        this.#components.delete(compKey);
                    } catch (error) {
                        this.#logError(`Error disabling component ${component.name}`, error);
                    }
                }
            }

            // Clear private field references
            this.#dimming = null;
            this.#displayManager = null;
            this.#pixelShift = null;
            this.#pixelRefresh = null;
            
            // Remove indicator
            if (this.#indicator) {
                try {
                    this.#indicator.destroy();
                } catch (error) {
                    this.#logError('Error destroying indicator', error);
                }
                this.#indicator = null;
            }
            
            // Clean up resource bundle
            if (this.#resourceBundle) {
                this.#resourceBundle.destroy().catch(error => {
                    this.#logError('Error destroying resource bundle', error);
                });
                this.#resourceBundle = null;
            }
            
            // Clean up signal manager
            if (this.#signalManager) {
                try {
                    this.#signalManager.destroy();
                } catch (error) {
                    this.#logError('Error destroying signal manager', error);
                }
                this.#signalManager = null;
            }
            
            // Clean up resource manager
            if (this.#resourceManager) {
                try {
                    this.#resourceManager.destroy();
                } catch (error) {
                    this.#logError('Error destroying resource manager', error);
                }
                this.#resourceManager = null;
            }
            
            // Abort any pending operations
            this.#abortController.abort();
            
            // Clear any initialization promises
            this.#initPromises.clear();
            this.#components.clear();
            
            // Clear settings reference
            this.#settings = null;
            this.#componentsReady = false;
            
            // Stop performance timer
            disableTimer.stop();
            
            // Disable metrics at the end
            metrics.setEnabled(false);
            
            this.#log('OLED Care extension disabled');
        } catch (error) {
            console.error(`[${OledCareExtension.EXTENSION_ID}] Error disabling extension:`, error);
            
            // Try to stop metrics even if there's an error
            try {
                metrics.setEnabled(false);
            } catch (e) {
                console.error(`[${OledCareExtension.EXTENSION_ID}] Error disabling metrics:`, e);
            }
        }
    }

    /**
     * Open the extension preferences dialog
     */
    openPrefs() {
        this.openPreferences();
    }
    
    /**
     * Get diagnostic information about the extension
     * @returns {object} Diagnostic information
     */
    getDiagnostics() {
        const diag = {
            version: this.metadata?.version || 'unknown',
            status: this.#status,
            componentsReady: this.#componentsReady,
            hasErrors: this.#hasErrors,
            debugMode: this.#debugMode,
            components: {}
        };
        
        // Add component information
        for (const [compKey, component] of Object.entries(OledCareExtension.COMPONENTS)) {
            const instance = this.#components.get(compKey);
            diag.components[compKey] = {
                available: !!instance,
                status: instance && typeof instance.getStatus === 'function' ? 
                    instance.getStatus() : 'unknown'
            };
        }
        
        // Add errors information
        diag.errors = errorRegistry.getStatistics();
        
        // Add metrics information if available
        if (metrics.isEnabled()) {
            diag.metrics = metrics.getMetrics();
        }
        
        return diag;
    }
    
    /**
     * Log a message to the console if debug mode is enabled
     * @param {string} message - Message to log
     * @private
     */
    #log(message) {
        if (this.#debugMode || isTestEnv) {
            console.log(`[${OledCareExtension.EXTENSION_ID}] ${message}`);
        }
    }
    
    /**
     * Log an error message
     * @param {string} message - Error message
     * @param {Error} [error] - Error object
     * @private
     */
    #logError(message, error) {
        console.error(`[${OledCareExtension.EXTENSION_ID}] ${message}`, error || '');
        
        // Track error in metrics
        metrics.incrementCounter('errors', 1, { 
            type: error?.name || 'Error',
            component: error?.component || 'Extension'
        });
        
        this.#hasErrors = true;
    }
} 