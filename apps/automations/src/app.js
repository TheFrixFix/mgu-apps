// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu (RHMI wiring patterns)
// Adapted from apps/robertn_waze_cluster/src/robertn_waze_cluster.js in robertnisipeanu/idrive-apps:
// isTrue, press de-dupe, userEvent fallback, entry-point registration, visibility reports,
// the foreground start (registerActive before initialized(), then visible and the last-executed entry point), shutdown.
'use strict';
/**
 * Automations: the iDrive pages for the Automations backend. The main native list
 * page (rhmiData/uiDescriptions/ID7): the title, a "Steering wheel" header,
 * the "Roller controls volume" checkbox and a status line under it, then the
 * "Volume acceleration" drop-down (Off, Low, Medium): picking an item
 * sends {"cmd":"set","feature":"rollerRemap","acceleration":<level>}; the
 * backend's state decides the item shown, and the drop-down is greyed
 * whenever the roller checkbox is.
 *
 * Easy exit: an "Easy exit" row under the master switch opens the Easy exit
 * page (container 2, ST_OnlineApps_AutomationsEasyExit): its "Driver seat"
 * checkbox switches easyExit, and a status line under it says what easy exit
 * is doing (Ready, Moving out, Out, ...).
 *
 * Master switch: the first row, "Automations on", with its own status row
 * shown only while a head-unit restart is needed. While it is off the
 * roller checkbox is greyed, keeps its setting and says "Automations are off".
 *
 * The backend's state decides everything the page shows (src/view.js). While
 * there is no state (no backend, or the connection is gone) the checkbox is
 * greyed and the status line says so. A press on the checkbox sends
 * {"cmd":"set","feature":"rollerRemap","enabled":<the opposite of the
 * backend's setting>}; the HMI ticks the box itself, and the next state push
 * writes the backend's answer over it.
 */
const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const logging = require('oap-sdk/src/logging/logging');
const { BackendClient } = require('./backend_client.js');
const filelog = require('./filelog.js');
const { rollerView, masterView, accelView, easyExitView, ACCEL_LEVELS } = require('./view.js');

const logger = logging.getSDKLogger();

const STATE_NAME = 'ST_OnlineApps_Automations';
const ROLLER_NAME = 'autoRoller';
const STATUS_NAME = 'autoRollerStatus';
const MASTER_NAME = 'autoMaster';
const MASTER_STATUS_NAME = 'autoMasterStatus';
const ACCEL_NAME = 'autoRollerAccel';
const EE_STATE_NAME = 'ST_OnlineApps_AutomationsEasyExit';
const EE_BUTTON_NAME = 'autoEasyExit';
const EE_NAME = 'autoEeOn';
const EE_STATUS_NAME = 'autoEeStatus';
const FEATURE = 'rollerRemap';
const PRESS_DEDUPE_MS = 400;
/* Start reasons that mean the user is looking: the tap (or command) that
 * started the app came before it existed, so no entryPointExecute follows. */
const FOREGROUND_REASONS = ['ENTRY_POINT', 'LUM', 'BOOKMARK', 'START_WIDGET', 'TRIGGER_HMI', 'SPEECH_COMMAND'];

/* RHMI event values arrive as booleans, or as 1/0 on some HMIs. */
function isTrue(raw) {
    return raw === true || raw === 'true' || raw === 1 || raw === '1';
}

class AutomationsApp extends OnlineApp {
    constructor(opts) {
        super();
        this._client = new BackendClient(Object.assign({ log: logger }, opts && opts.client));
        this._client.on('state', () => this._render());
        this._components = {};
        this._written = {};
        this._lastPress = {};
        this._rhmiReady = false;
        /* not _shutdown: oap-sdk 4.20.2's OnlineApp has a _shutdown method of its own, which start() binds */
        this._shutdownPromise = null;
        this.on('initialized', () => {
            this._onInitialized().catch((err) => logger.error(`automations init failed: ${err && err.message}`));
        });
        this.on('entryPointExecute', (uuid) => this._openPage(uuid));
        this.on('shutdown', (reason) => this._onShutdown(reason));
        this.on('error', (err) => logger.warn(`OnlineApp error: ${err && err.message}`));
    }

    _onInitialized() {
        filelog.initialized();
        filelog.milestone(`initialized (start reason ${this.startReason})`);
        this._client.start();
        if (!this.rhmiApplication) {
            logger.info('no RhmiApplication for this start; running without a page');
            return Promise.resolve(this.initialized());
        }
        const foreground = this._startedForeground();
        return this._setupPage()
            .then(() => filelog.milestone('page set up'))
            .then(() => this._registerEntryPoint())
            .then(() => {
                /* declared ACTIVE before initialized() reports the first app
                 * status, so the manager keeps a foreground start running */
                if (foreground && typeof this.registerActive === 'function') {
                    return Promise.resolve(this.registerActive())
                        .catch((err) => logger.warn(`registerActive failed: ${err && err.message}`));
                }
                return null;
            })
            .then(() => this.initialized())
            .then(() => {
                if (!foreground) {
                    return null;
                }
                this._reportVisible(true);
                /* none on a first start: the tile tapped is our own */
                const uuid = this._lastEntryPointUuid() || this._entryUuid;
                filelog.milestone(`foreground start: opening ${uuid || '(no entry point)'}`);
                return uuid ? this._openPage(uuid) : null;
            });
    }

    _startedForeground() {
        const data = typeof this.getVisibilityData === 'function' ? this.getVisibilityData() : null;
        const reason = (data && data.reason) || this.startReason;
        return !(data && data.visible === false) && FOREGROUND_REASONS.indexOf(reason) >= 0;
    }

    _lastEntryPointUuid() {
        if (typeof this.getLastExecutedEntryPointUuid === 'function') {
            return this.getLastExecutedEntryPointUuid();
        }
        return this.lastExecutedEntryPointUuid || null;
    }

    _setupPage() {
        const rhmi = this.rhmiApplication;
        this._state = rhmi.getByName(STATE_NAME);
        this._eeState = rhmi.getByName(EE_STATE_NAME);
        const names = [MASTER_NAME, MASTER_STATUS_NAME, ROLLER_NAME, STATUS_NAME, ACCEL_NAME, EE_BUTTON_NAME, EE_NAME,
            EE_STATUS_NAME];
        names.forEach((name) => { this._components[name] = rhmi.getByName(name); });
        if (!this._state || !this._eeState || names.some((name) => !this._components[name])) {
            return Promise.reject(new Error('uiDescription lacks the Automations page'));
        }
        /* checkbox name -> [feature, view] */
        const boxes = {};
        boxes[MASTER_NAME] = ['master', masterView];
        boxes[ROLLER_NAME] = [FEATURE, rollerView];
        boxes[EE_NAME] = ['easyExit', easyExitView];
        const byId = {};
        Object.keys(boxes).forEach((name) => {
            const comp = this._components[name];
            comp.on('action', () => this._onPress(name, boxes[name][0], boxes[name][1]));
            try {
                byId[Number(comp.getId())] = name;
            } catch (e) {
                /* no id: action events only */
            }
        });
        /* the HMI moves the drop-down's choice itself; the backend's state
         * then decides what it shows */
        this._components[ACCEL_NAME].on('action', (ev) => this._onAccel(ev && ev.row));
        const eeButton = this._components[EE_BUTTON_NAME];
        eeButton.on('action', () => this._openEasyExit());
        let eeButtonId = null;
        try {
            eeButtonId = Number(eeButton.getId());
        } catch (e) {
            /* no id: action events only */
        }
        /* some HMIs deliver presses only as the application's userEvent */
        rhmi.on('userEvent', (ev) => {
            if (!ev || ev.eventType !== 'ACTION') {
                return;
            }
            const name = byId[Number(ev.sourceId)];
            if (name) {
                this._onPress(name, boxes[name][0], boxes[name][1]);
            } else if (eeButtonId !== null && Number(ev.sourceId) === eeButtonId) {
                this._openEasyExit();
            }
        });
        rhmi.on('restoreHmi', () => {
            this._written = {};
            this._render();
        });
        this._state.on('visible', (ev) => this._onVisible(ev));
        this._eeState.on('visible', (ev) => this._onVisible(ev));
        return Promise.resolve(this._state.updateResources ? this._state.updateResources() : null).then(() => {
            this._rhmiReady = true;
            this._render();
        });
    }

    _onVisible(ev) {
        if (isTrue(ev && ev.visible)) {
            this._reportVisible(true);
            /* a fresh state each time a page shows */
            this._client.get();
        } else {
            this._reportVisible(false);
        }
    }

    _openEasyExit() {
        const now = Date.now();
        if (now - (this._lastPress[EE_BUTTON_NAME] || 0) < PRESS_DEDUPE_MS) {
            return;
        }
        this._lastPress[EE_BUTTON_NAME] = now;
        Promise.resolve(this.rhmiApplication.openState(EE_STATE_NAME))
            .then(() => filelog.milestone('easy exit page opened'))
            .catch((err) => logger.warn(`openState ${EE_STATE_NAME} failed: ${err && err.message}`));
    }

    _registerEntryPoint() {
        const described = (this.appDescription && this.appDescription.application.entryPoints) || [];
        const ours = (this.getEntryPoints() || []).find(
            (ep) => described.some((d) => d.uuid === ep.getDescription().uuid));
        if (!ours) {
            return Promise.reject(new Error('no entry point handed over by the app manager'));
        }
        const uuid = ours.getDescription().uuid;
        this._entryUuid = uuid;
        return Promise.resolve(ours.init())
            .then(() => this.rhmiApplication.mapEntryState(uuid, this._state))
            .then(() => ours.setAvailability('ENABLED'))
            .then(() => filelog.milestone(`entry point ${uuid} ENABLED`));
    }

    _openPage(uuid) {
        if (this._shutdownPromise || !this.rhmiApplication || !uuid) {
            return Promise.resolve();
        }
        return Promise.resolve(this.rhmiApplication.openEntryState(uuid))
            .then(() => filelog.milestone(`page opened (${uuid})`))
            .catch((err) => logger.warn(`openEntryState failed: ${err && err.message}`));
    }

    _onPress(name, feature, viewOf) {
        const now = Date.now();
        if (now - (this._lastPress[name] || 0) < PRESS_DEDUPE_MS) {
            return;
        }
        this._lastPress[name] = now;
        /* the HMI flipped the tick itself: write the backend's value again */
        delete this._written[`${name}:checked`];
        const view = viewOf(this._client.state);
        if (!view.available) {
            logger.info(`${name} pressed while unavailable; ignored`);
            this._render();
            return;
        }
        const id = this._client.set(feature, !view.checked);
        logger.info(`set ${feature} ${!view.checked} (id ${id})`);
    }

    _onAccel(row) {
        const now = Date.now();
        if (now - (this._lastPress[ACCEL_NAME] || 0) < PRESS_DEDUPE_MS) {
            return;
        }
        this._lastPress[ACCEL_NAME] = now;
        delete this._written[`${ACCEL_NAME}:selected`];
        const level = ACCEL_LEVELS[Number(row)];
        const view = accelView(this._client.state);
        if (!view.available || !level) {
            logger.info(`${ACCEL_NAME} item ${row} picked while unavailable or unknown; ignored`);
            this._render();
            return;
        }
        const id = this._client.setAcceleration(level);
        logger.info(`set rollerRemap acceleration ${level} (id ${id})`);
    }

    _render() {
        if (!this._rhmiReady) {
            return;
        }
        const state = this._client.state;
        this._renderBox(MASTER_NAME, MASTER_STATUS_NAME, masterView(state));
        this._renderBox(ROLLER_NAME, STATUS_NAME, rollerView(state));
        this._renderAccel(accelView(state));
        this._renderBox(EE_NAME, EE_STATUS_NAME, easyExitView(state));
    }

    /* The drop-down has no setEnabled in the oap-sdk, only the property;
     * its choice is the component's SelectedItem cell. */
    _renderAccel(view) {
        const dd = this._components[ACCEL_NAME];
        this._write(`${ACCEL_NAME}:enabled`, view.available, (v) =>
            (dd.setEnabled ? dd.setEnabled(v) : dd.setProperty('Enabled', v ? 1 : 0, 'UInt')));
        this._write(`${ACCEL_NAME}:selected`, view.selected, (v) => dd.setValue('SelectedItem', v, 'UInt'));
    }

    _renderBox(boxName, statusName, view) {
        const box = this._components[boxName];
        const status = this._components[statusName];
        this._write(`${boxName}:enabled`, view.available, (v) =>
            (box.setEnabled ? box.setEnabled(v) : box.setProperty('Enabled', v ? 1 : 0, 'UInt')));
        this._write(`${boxName}:checked`, view.checked, (v) => box.setValue(0, 'eParam_RowSelected', v, 'Bool'));
        this._write(`${statusName}:text`, view.status, (v) => status.setValue(0, 'Text', v, 'Text'));
        this._write(`${statusName}:visible`, view.status !== '', (v) => status.setVisible(v));
    }

    /* Writes a widget value unless the page shows it already. */
    _write(key, value, fn) {
        if (this._written[key] === value) {
            return;
        }
        this._written[key] = value;
        Promise.resolve().then(() => fn(value)).catch((err) => {
            delete this._written[key];
            logger.warn(`writing ${key} failed: ${err && err.message}`);
        });
    }

    _reportVisible(visible) {
        if (!this._initialized || !this._appStatusService) {
            return;
        }
        filelog.milestone(visible ? 'visible' : 'hidden');
        const calls = visible ? ['registerActive', 'registerHmiVisible'] : ['unregisterHmiVisible', 'registerInactive'];
        calls.forEach((name) => {
            if (typeof this[name] === 'function') {
                Promise.resolve(this[name]()).catch((err) => logger.warn(`${name} failed: ${err && err.message}`));
            }
        });
    }

    _onShutdown(reason) {
        if (this._shutdownPromise) {
            return this._shutdownPromise;
        }
        logger.info(`automations shutdown: ${JSON.stringify(reason)}`);
        this._client.stop();
        this._shutdownPromise = Promise.resolve()
            .then(() => (this.destroyBundles ? this.destroyBundles() : null))
            .catch((err) => logger.info(`destroyBundles: ${err && err.message}`))
            .then(() => process.exit(0));
        return this._shutdownPromise;
    }
}

module.exports = { AutomationsApp, STATE_NAME, ROLLER_NAME, STATUS_NAME, MASTER_NAME, MASTER_STATUS_NAME, ACCEL_NAME,
    EE_STATE_NAME, EE_BUTTON_NAME, EE_NAME, EE_STATUS_NAME };
