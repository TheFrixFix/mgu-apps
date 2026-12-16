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
 * page (container 2, ST_OnlineApps_AutomationsEasyExit): "Driver seat" and
 * "Passenger seat" checkboxes, each with a status line under it (Ready,
 * Moving out, Out, Blocked: rear passenger, Fault: <why>, Disabled: Comfort's
 * easy exit is on, ...; the passenger row is greyed for an older backend
 * without easyExit.passenger). "Driver seat" switches easyExit; "Passenger
 * seat" sends {"cmd":"set","feature":"easyExit","passenger":{"enabled":...}}.
 * Under them, "Disabled with rear passengers" sends rearBlock. Under an
 * "Exit position" header (and a "Passenger exit position" header for the
 * second seat): each seat's "Exit position" drop-down (Fixed, Automatic)
 * sends its exitMode; in Fixed, "Save current position as exit position"
 * sends {"cmd":"saveExitPosition","seat":"driver"|"passenger"} and the line
 * under it says what is saved (or why a save was refused), and "Save all
 * axes" sends its saveAllAxes; in Automatic, "Seat moves back" (A little,
 * Medium, Max) sends its moveBack. The rows that don't apply to the chosen
 * mode are greyed (the oap-sdk's drop-down can't be hidden). Under a
 * "Return" header, "Return even if the seat was moved" sends returnIfMoved.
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
const { rollerView, masterView, accelView, easyExitView, passengerEasyExitView, rearBlockView, returnIfMovedView, exitPositionView, ACCEL_LEVELS, EXIT_MODES, MOVE_BACKS } = require('./view.js');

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
const EE_MODE_NAME = 'autoEeMode';
const EE_SAVE_NAME = 'autoEeSave';
const EE_SAVED_NAME = 'autoEeSaved';
const EE_ALL_NAME = 'autoEeAllAxes';
const EE_REAR_NAME = 'autoEeRearBlock';
const EE_BACK_NAME = 'autoEeMoveBack';
const EE_RETURN_NAME = 'autoEeReturnIfMoved';
const EE_PASS_NAME = 'autoEePassenger';
const EE_PASS_STATUS_NAME = 'autoEePassengerStatus';
const EE_PASS_HEAD_NAME = 'autoEeHeadPassengerPosition';
const EE_PASS_MODE_NAME = 'autoEePassengerMode';
const EE_PASS_SAVE_NAME = 'autoEePassengerSave';
const EE_PASS_SAVED_NAME = 'autoEePassengerSaved';
const EE_PASS_ALL_NAME = 'autoEePassengerAllAxes';
const EE_PASS_BACK_NAME = 'autoEePassengerBack';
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
        this._saveId = null;
        this._saveSeat = 'driver';
        this._saveError = '';
        this._passengerSaveError = '';
        this._client.on('reply', (msg) => this._onReply(msg));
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
            EE_STATUS_NAME, EE_MODE_NAME, EE_SAVE_NAME, EE_SAVED_NAME, EE_ALL_NAME, EE_BACK_NAME, EE_REAR_NAME,
            EE_RETURN_NAME, EE_PASS_NAME, EE_PASS_STATUS_NAME, EE_PASS_HEAD_NAME, EE_PASS_MODE_NAME, EE_PASS_SAVE_NAME,
            EE_PASS_SAVED_NAME, EE_PASS_ALL_NAME, EE_PASS_BACK_NAME];
        names.forEach((name) => { this._components[name] = rhmi.getByName(name); });
        if (!this._state || !this._eeState || names.some((name) => !this._components[name])) {
            return Promise.reject(new Error('uiDescription lacks the Automations page'));
        }
        /* checkbox name -> [feature, view, optional sender] */
        const boxes = {};
        boxes[MASTER_NAME] = ['master', masterView];
        boxes[ROLLER_NAME] = [FEATURE, rollerView];
        boxes[EE_NAME] = ['easyExit', easyExitView];
        boxes[EE_PASS_NAME] = ['easyExit', passengerEasyExitView,
            (view) => this._client.setEasyExit({ passenger: { enabled: !view.checked } })];
        const byId = {};
        Object.keys(boxes).forEach((name) => {
            const comp = this._components[name];
            comp.on('action', () => this._onPress(name, boxes[name][0], boxes[name][1], boxes[name][2]));
            try {
                byId[Number(comp.getId())] = name;
            } catch (e) {
                /* no id: action events only */
            }
        });
        /* the HMI moves the drop-down's choice itself; the backend's state
         * then decides what it shows */
        this._components[ACCEL_NAME].on('action', (ev) => this._onAccel(ev && ev.row));
        this._components[EE_MODE_NAME].on('action', (ev) => this._onPick(EE_MODE_NAME, ev && ev.row, EXIT_MODES, 'exitMode',
            (v) => v.mode.available, 'driver'));
        this._components[EE_BACK_NAME].on('action', (ev) => this._onPick(EE_BACK_NAME, ev && ev.row, MOVE_BACKS, 'moveBack',
            (v) => v.moveBack.available, 'driver'));
        this._components[EE_PASS_MODE_NAME].on('action', (ev) => this._onPick(EE_PASS_MODE_NAME, ev && ev.row, EXIT_MODES, 'exitMode',
            (v) => v.mode.available, 'passenger'));
        this._components[EE_PASS_BACK_NAME].on('action', (ev) => this._onPick(EE_PASS_BACK_NAME, ev && ev.row, MOVE_BACKS, 'moveBack',
            (v) => v.moveBack.available, 'passenger'));
        /* buttons and the Save all axes checkbox: name -> what a press does */
        const buttons = {};
        buttons[EE_BUTTON_NAME] = () => this._openEasyExit();
        buttons[EE_SAVE_NAME] = () => this._onSave('driver');
        buttons[EE_ALL_NAME] = () => this._onAllAxes(EE_ALL_NAME, 'driver');
        buttons[EE_REAR_NAME] = () => this._onRearBlock();
        buttons[EE_RETURN_NAME] = () => this._onReturnIfMoved();
        buttons[EE_PASS_SAVE_NAME] = () => this._onSave('passenger');
        buttons[EE_PASS_ALL_NAME] = () => this._onAllAxes(EE_PASS_ALL_NAME, 'passenger');
        const buttonById = {};
        Object.keys(buttons).forEach((name) => {
            this._components[name].on('action', buttons[name]);
            try {
                buttonById[Number(this._components[name].getId())] = buttons[name];
            } catch (e) {
                /* no id: action events only */
            }
        });
        /* some HMIs deliver presses only as the application's userEvent */
        rhmi.on('userEvent', (ev) => {
            if (!ev || ev.eventType !== 'ACTION') {
                return;
            }
            const name = byId[Number(ev.sourceId)];
            if (name) {
                this._onPress(name, boxes[name][0], boxes[name][1], boxes[name][2]);
            } else if (buttonById[Number(ev.sourceId)]) {
                buttonById[Number(ev.sourceId)]();
            }
        });
        rhmi.on('restoreHmi', () => {
            this._written = {};
            this._render();
        });
        this._state.on('visible', (ev) => this._onVisible(ev));
        this._eeState.on('visible', (ev) => this._onVisible(ev));
        /* each state sends its own rows and fixed texts: a page left out here opens blank */
        const sent = [this._state, this._eeState].map((st) => (st.updateResources ? st.updateResources() : null));
        return Promise.all(sent).then(() => {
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

    _onPress(name, feature, viewOf, sender) {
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
        const id = sender ? sender(view) : this._client.set(feature, !view.checked);
        logger.info(`${name} set ${feature} ${!view.checked} (id ${id})`);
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

    /* A press is taken once per PRESS_DEDUPE_MS (action and userEvent may both come). */
    _fresh(name) {
        const now = Date.now();
        if (now - (this._lastPress[name] || 0) < PRESS_DEDUPE_MS) {
            return false;
        }
        this._lastPress[name] = now;
        return true;
    }

    /* An exit position drop-down's item picked: set that seat's easyExit field to it. */
    _onPick(name, row, values, field, usable, seat) {
        if (!this._fresh(name)) {
            return;
        }
        delete this._written[`${name}:selected`];
        const value = values[Number(row)];
        const which = seat === 'passenger' ? 'passenger' : 'driver';
        const err = which === 'passenger' ? this._passengerSaveError : this._saveError;
        if (!usable(exitPositionView(this._client.state, err, which)) || !value) {
            logger.info(`${name} item ${row} picked while unavailable or unknown; ignored`);
            this._render();
            return;
        }
        const fields = {};
        fields[field] = value;
        const id = this._client.setEasyExit(which === 'passenger' ? { passenger: fields } : fields);
        logger.info(`set easyExit ${which === 'passenger' ? 'passenger ' : ''}${field} ${value} (id ${id})`);
    }

    _onAllAxes(name, seat) {
        if (!this._fresh(name)) {
            return;
        }
        delete this._written[`${name}:checked`];
        const which = seat === 'passenger' ? 'passenger' : 'driver';
        const err = which === 'passenger' ? this._passengerSaveError : this._saveError;
        const view = exitPositionView(this._client.state, err, which).allAxes;
        if (!view.available) {
            this._render();
            return;
        }
        const id = this._client.setEasyExit(which === 'passenger' ? { passenger: { saveAllAxes: !view.checked } } : { saveAllAxes: !view.checked });
        logger.info(`set easyExit ${which === 'passenger' ? 'passenger ' : ''}saveAllAxes ${!view.checked} (id ${id})`);
    }

    _onRearBlock() {
        if (!this._fresh(EE_REAR_NAME)) {
            return;
        }
        delete this._written[`${EE_REAR_NAME}:checked`];
        const view = rearBlockView(this._client.state);
        if (!view.available) {
            this._render();
            return;
        }
        const id = this._client.setEasyExit({ rearBlock: !view.checked });
        logger.info(`set easyExit rearBlock ${!view.checked} (id ${id})`);
    }

    _onReturnIfMoved() {
        if (!this._fresh(EE_RETURN_NAME)) {
            return;
        }
        delete this._written[`${EE_RETURN_NAME}:checked`];
        const view = returnIfMovedView(this._client.state);
        if (!view.available) {
            this._render();
            return;
        }
        const id = this._client.setEasyExit({ returnIfMoved: !view.checked });
        logger.info(`set easyExit returnIfMoved ${!view.checked} (id ${id})`);
    }

    _onSave(seat) {
        const which = seat === 'passenger' ? 'passenger' : 'driver';
        const name = which === 'passenger' ? EE_PASS_SAVE_NAME : EE_SAVE_NAME;
        const err = which === 'passenger' ? this._passengerSaveError : this._saveError;
        if (!this._fresh(name) || !exitPositionView(this._client.state, err, which).save.available) {
            return;
        }
        if (which === 'passenger') this._passengerSaveError = '';
        else this._saveError = '';
        this._saveSeat = which;
        this._saveId = this._client.saveExitPosition(which);
        logger.info(`saveExitPosition ${which} (id ${this._saveId})`);
        this._render();
    }

    _onReply(msg) {
        if (this._saveId === null || msg.id !== this._saveId) {
            return;
        }
        this._saveId = null;
        const why = msg.ok ? '' : String(msg.error || 'refused');
        if (this._saveSeat === 'passenger') this._passengerSaveError = why;
        else this._saveError = why;
        this._render();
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
        this._renderBox(EE_PASS_NAME, EE_PASS_STATUS_NAME, passengerEasyExitView(state));
        const rear = rearBlockView(state);
        const rearBox = this._components[EE_REAR_NAME];
        this._renderEnabled(EE_REAR_NAME, rear.available);
        this._write(`${EE_REAR_NAME}:checked`, rear.checked, (v) => rearBox.setValue(0, 'eParam_RowSelected', v, 'Bool'));
        const ret = returnIfMovedView(state);
        const retBox = this._components[EE_RETURN_NAME];
        this._renderEnabled(EE_RETURN_NAME, ret.available);
        this._write(`${EE_RETURN_NAME}:checked`, ret.checked, (v) => retBox.setValue(0, 'eParam_RowSelected', v, 'Bool'));
        const ep = exitPositionView(state, this._saveError, 'driver');
        this._renderDropDown(EE_MODE_NAME, ep.mode);
        this._renderDropDown(EE_BACK_NAME, ep.moveBack);
        this._renderEnabled(EE_SAVE_NAME, ep.save.available);
        const saved = this._components[EE_SAVED_NAME];
        this._write(`${EE_SAVED_NAME}:text`, ep.saved.text, (v) => saved.setValue(0, 'Text', v, 'Text'));
        this._write(`${EE_SAVED_NAME}:visible`, ep.saved.visible, (v) => saved.setVisible(v));
        const all = this._components[EE_ALL_NAME];
        this._renderEnabled(EE_ALL_NAME, ep.allAxes.available);
        this._write(`${EE_ALL_NAME}:checked`, ep.allAxes.checked, (v) => all.setValue(0, 'eParam_RowSelected', v, 'Bool'));
        const pep = exitPositionView(state, this._passengerSaveError, 'passenger');
        this._renderDropDown(EE_PASS_MODE_NAME, pep.mode);
        this._renderDropDown(EE_PASS_BACK_NAME, pep.moveBack);
        this._renderEnabled(EE_PASS_SAVE_NAME, pep.save.available);
        const psaved = this._components[EE_PASS_SAVED_NAME];
        this._write(`${EE_PASS_SAVED_NAME}:text`, pep.saved.text, (v) => psaved.setValue(0, 'Text', v, 'Text'));
        this._write(`${EE_PASS_SAVED_NAME}:visible`, pep.saved.visible, (v) => psaved.setVisible(v));
        const pall = this._components[EE_PASS_ALL_NAME];
        this._renderEnabled(EE_PASS_ALL_NAME, pep.allAxes.available);
        this._write(`${EE_PASS_ALL_NAME}:checked`, pep.allAxes.checked, (v) => pall.setValue(0, 'eParam_RowSelected', v, 'Bool'));
    }

    _renderAccel(view) {
        this._renderDropDown(ACCEL_NAME, view);
    }

    /* The drop-down has no setEnabled in the oap-sdk, only the property;
     * its choice is the component's SelectedItem cell. */
    _renderDropDown(name, view) {
        const dd = this._components[name];
        this._renderEnabled(name, view.available);
        this._write(`${name}:selected`, view.selected, (v) => dd.setValue('SelectedItem', v, 'UInt'));
    }

    _renderEnabled(name, available) {
        const c = this._components[name];
        this._write(`${name}:enabled`, available, (v) =>
            (c.setEnabled ? c.setEnabled(v) : c.setProperty('Enabled', v ? 1 : 0, 'UInt')));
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
    EE_STATE_NAME, EE_BUTTON_NAME, EE_NAME, EE_STATUS_NAME, EE_MODE_NAME, EE_SAVE_NAME, EE_SAVED_NAME, EE_ALL_NAME, EE_BACK_NAME,
    EE_PASS_NAME, EE_PASS_STATUS_NAME, EE_PASS_HEAD_NAME, EE_PASS_MODE_NAME, EE_PASS_SAVE_NAME, EE_PASS_SAVED_NAME,
    EE_PASS_ALL_NAME, EE_PASS_BACK_NAME };
