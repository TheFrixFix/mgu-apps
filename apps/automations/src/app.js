// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu (RHMI wiring patterns)
// Adapted from apps/robertn_waze_cluster/src/robertn_waze_cluster.js in robertnisipeanu/idrive-apps:
// isTrue, press de-dupe, userEvent fallback, entry-point registration, visibility reports,
// the foreground start (registerActive before initialized(), then visible and the last-executed entry point), shutdown.
'use strict';
/**
 * Automations: the iDrive pages for the Automations backend, native list
 * pages (rhmiData/uiDescriptions/ID7), arranged by place in the car.
 *
 * Main page: "Automations on" (the master switch, with a restart line under
 * it shown only while a head-unit restart is needed), then one entry row per
 * page under it (ENTRIES): "Driver seat", "Passenger seat", "Steering wheel".
 *
 * Driver seat and Passenger seat pages (SEATS): under an "Easy exit" header,
 * the seat's "Easy exit" checkbox with its status after a "·" in the row
 * itself, "Exit position" (Fixed, Automatic), "Save current position as exit
 * position" with a line under it saying what is saved (or why a save was
 * refused), "Save all axes", "Auto move distance" (A little, Medium, Max),
 * "Disabled with rear passengers" and "Return even if the seat was moved".
 * Every row sets that seat's own value: the driver's top-level easyExit
 * fields, the passenger's nested in "passenger". The rows that don't apply
 * to the chosen exit mode are hidden.
 *
 * Steering wheel page: under a "Roller remap" header, "Roller controls volume" with
 * its status after a "·", "Roller steps" (which opens the Roller steps page of
 * nine checkbox rows, one ticked) and "Roller press mutes".
 *
 * That is the full-width layout. The package ships the half-width one it is
 * derived from (ui/half, tools/layout.js): each page a narrow list with a
 * pane on the right, a preview per focusable row that the HMI shows while
 * the row has focus. The main page's entry rows name the page they open
 * instead, so the pane shows that page (the HMI's state preview). The four
 * settings with choices are drop-downs at full width and value lists at half
 * width, which the HMI opens in place; the app drives both the same way.
 * At half width the rows have short labels ("Save as exit position", "Not with
 * rear passengers", "Return even if moved", "Roller for volume"), a status row
 * shows a short word after its "·" ("Easy exit · Out"), and each row's pane
 * shows its live text (what the status means, the restart texts, what is
 * saved) above its help; the lines under rows stay hidden. The app knows its
 * layout by whether the description has the panes.
 *
 * The backend's state decides everything the pages show (src/view.js). While
 * there is no state every row is greyed and the status rows say so. A press
 * sends the opposite of the backend's setting; the HMI ticks the box itself,
 * and the next state push writes the backend's answer over it.
 *
 * Parts: _setupPage (finds the widgets and wires presses), _openState (an
 * entry row), _onPress / _onStep / _onPick / _onSeatBox / _onSave (what a
 * press or pick sends), _exitView (a seat's exit position rows), _render and
 * its _render* helpers (state -> widgets).
 */
const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const logging = require('oap-sdk/src/logging/logging');
const { BackendClient } = require('./backend_client.js');
const filelog = require('./filelog.js');
const { HELP, LONG_LABELS, paneText, withStatus, rollerView, masterView, stepsView, stepsEntryView, pressMutesView,
    easyExitView, passengerEasyExitView, rearBlockView, returnIfMovedView, exitPositionView, STEPS, EXIT_MODES, MOVE_BACKS } = require('./view.js');

const logger = logging.getSDKLogger();

const STATE_NAME = 'ST_OnlineApps_Automations';
const PAGES = {
    driver: 'ST_OnlineApps_AutomationsDriver',
    passenger: 'ST_OnlineApps_AutomationsPassenger',
    wheel: 'ST_OnlineApps_AutomationsWheel',
    steps: 'ST_OnlineApps_AutomationsRollerSteps'
};
/* entry row on the main page -> the page it opens */
const ENTRIES = { autoDriverSeat: PAGES.driver, autoPassengerSeat: PAGES.passenger, autoWheel: PAGES.wheel };
const MASTER_NAME = 'autoMaster';
const MASTER_STATUS_NAME = 'autoMasterStatus';
const ROLLER_NAME = 'autoRoller';
const STEPS_ENTRY_NAME = 'autoRollerStepsEntry';
const STEP_NAMES = STEPS.map((mode, i) => `autoRollerStep${i}`);
const PRESS_NAME = 'autoRollerPress';
const ROLLER_LABEL = 'Roller for volume';
const STEPS_ENTRY_LABEL = 'Roller steps';
const PRESS_LABEL = 'Roller press mutes';
const EASY_EXIT_LABEL = 'Easy exit';
/* the preview a focusable row names (half width only): its pane */
const paneOf = (name) => `${name}Pane`;
/* each seat page's rows, and the view of its "Easy exit" row */
const SEATS = {
    driver: { on: 'autoEeOn', mode: 'autoEeMode', save: 'autoEeSave', saved: 'autoEeSaved', all: 'autoEeAllAxes',
        back: 'autoEeMoveBack', rear: 'autoEeRearBlock', ret: 'autoEeReturnIfMoved', view: easyExitView },
    passenger: { on: 'autoEePassenger', mode: 'autoEePassengerMode', save: 'autoEePassengerSave', saved: 'autoEePassengerSaved',
        all: 'autoEePassengerAllAxes', back: 'autoEePassengerBack', rear: 'autoEePassengerRearBlock',
        ret: 'autoEePassengerReturnIfMoved', view: passengerEasyExitView }
};
/* the lines under rows, shown at full width only (their text goes into a pane at half width) */
const LINES = [MASTER_STATUS_NAME, SEATS.driver.saved, SEATS.passenger.saved];
/* the rows with no preview of their own: those lines, and the entry rows, whose pane is the page they open */
const NO_PANE = LINES.concat(Object.keys(ENTRIES));
/* an action event's row when it is about no row (the oap-sdk ignores it too) */
const NO_ROW = 0xffffffff;
const PRESS_DEDUPE_MS = 400;
/* AUTOMATIONS_PRESS_DEDUPE_MS: a shorter window, for the bench test only (tools/test.js); unset on the car. */
function dedupeMs() {
    return Number(process.env.AUTOMATIONS_PRESS_DEDUPE_MS) || PRESS_DEDUPE_MS;
}
/* Start reasons that mean the user is looking: the tap (or command) that
 * started the app came before it existed, so no entryPointExecute follows. */
const FOREGROUND_REASONS = ['ENTRY_POINT', 'LUM', 'BOOKMARK', 'START_WIDGET', 'TRIGGER_HMI', 'SPEECH_COMMAND'];

/* RHMI event values arrive as booleans, or as 1/0 on some HMIs. */
function isTrue(raw) {
    return raw === true || raw === 'true' || raw === 1 || raw === '1';
}

/* The fields of a seat's set: top-level for the driver, nested in "passenger" for the passenger. */
function seatFields(seat, fields) {
    return seat === 'passenger' ? { passenger: fields } : fields;
}

class AutomationsApp extends OnlineApp {
    constructor(opts) {
        super();
        this._client = new BackendClient(Object.assign({ log: logger }, opts && opts.client));
        this._client.on('state', () => this._render());
        this._components = {};
        this._written = {};
        this._lastPress = {};
        this._dedupeMs = dedupeMs();
        this._rhmiReady = false;
        this._saveId = null;
        this._saveSeat = 'driver';
        this._saveErrors = { driver: '', passenger: '' };
        /* the layout of the description the app runs with: half width (panes) or full width; known once the page is set up */
        this._half = false;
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
        const stateNames = [STATE_NAME].concat(Object.keys(PAGES).map((k) => PAGES[k]));
        this._states = stateNames.map((name) => rhmi.getByName(name));
        this._state = this._states[0];
        const names = [MASTER_NAME, MASTER_STATUS_NAME, ROLLER_NAME, STEPS_ENTRY_NAME, PRESS_NAME].concat(Object.keys(ENTRIES), STEP_NAMES);
        Object.keys(SEATS).forEach((seat) => Object.keys(SEATS[seat]).filter((k) => k !== 'view')
            .forEach((k) => names.push(SEATS[seat][k])));
        /* half width: every focusable row but an entry row has its pane */
        this._half = !!rhmi.getByName(paneOf(MASTER_NAME));
        const all = this._half ? names.concat(names.filter((n) => NO_PANE.indexOf(n) < 0).map(paneOf)) : names;
        all.forEach((name) => { this._components[name] = rhmi.getByName(name); });
        if (this._states.some((st) => !st) || all.some((name) => !this._components[name])) {
            return Promise.reject(new Error('uiDescription lacks an Automations page'));
        }
        /* a press, by component name; checkboxes are told apart for the userEvent path only by this table */
        const presses = {};
        presses[MASTER_NAME] = () => this._onPress(MASTER_NAME, masterView, (v) => this._client.set('master', !v.checked));
        presses[ROLLER_NAME] = () => this._onPress(ROLLER_NAME, rollerView, (v) => this._client.set('rollerRemap', !v.checked));
        presses[PRESS_NAME] = () => this._onPress(PRESS_NAME, pressMutesView, (v) => this._client.setPressMutes(!v.checked));
        presses[STEPS_ENTRY_NAME] = () => this._openState(STEPS_ENTRY_NAME, PAGES.steps);
        STEP_NAMES.forEach((name, i) => { presses[name] = () => this._onStep(name, i); });
        Object.keys(ENTRIES).forEach((name) => { presses[name] = () => this._openState(name, ENTRIES[name]); });
        Object.keys(SEATS).forEach((seat) => {
            const s = SEATS[seat];
            presses[s.on] = () => this._onPress(s.on, s.view,
                (v) => this._client.setEasyExit(seatFields(seat, { enabled: !v.checked })));
            presses[s.save] = () => this._onSave(seat);
            presses[s.all] = () => this._onSeatBox(s.all, seat, 'saveAllAxes', (state) => this._exitView(state, seat).allAxes);
            presses[s.rear] = () => this._onSeatBox(s.rear, seat, 'rearBlock', (state) => rearBlockView(state, seat));
            presses[s.ret] = () => this._onSeatBox(s.ret, seat, 'returnIfMoved', (state) => returnIfMovedView(state, seat));
        });
        const byId = {};
        Object.keys(presses).forEach((name) => {
            this._components[name].on('action', presses[name]);
            try {
                byId[Number(this._components[name].getId())] = presses[name];
            } catch (e) {
                /* no id: action events only */
            }
        });
        /* the HMI moves a list's choice itself; the backend's state then decides what it shows. An action without
         * an item (a value list opened or closed) is no pick, and must not use up the dedupe window */
        const onChoice = (name, take) => this._components[name].on('action', (ev) => {
            if (ev && ev.row !== undefined && ev.row !== NO_ROW) take(ev.row);
        });
        Object.keys(SEATS).forEach((seat) => {
            const s = SEATS[seat];
            onChoice(s.mode, (row) => this._onPick(s.mode, row, EXIT_MODES, 'exitMode', 'mode', seat));
            onChoice(s.back, (row) => this._onPick(s.back, row, MOVE_BACKS, 'moveBack', 'moveBack', seat));
        });
        /* some HMIs deliver presses only as the application's userEvent */
        rhmi.on('userEvent', (ev) => {
            if (ev && ev.eventType === 'ACTION' && byId[Number(ev.sourceId)]) {
                byId[Number(ev.sourceId)]();
            }
        });
        rhmi.on('restoreHmi', () => {
            this._written = {};
            this._render();
        });
        this._states.forEach((st) => st.on('visible', (ev) => this._onVisible(ev)));
        /* each state sends its own rows and fixed texts: a page left out here opens blank */
        const sent = this._states.map((st) => (st.updateResources ? st.updateResources() : null));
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

    /* An entry row pressed: opens its page. */
    _openState(name, stateName) {
        if (!this._fresh(name)) {
            return;
        }
        Promise.resolve(this.rhmiApplication.openState(stateName))
            .then(() => filelog.milestone(`${stateName} opened`))
            .catch((err) => logger.warn(`openState ${stateName} failed: ${err && err.message}`));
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

    /* A checkbox with a view ({available, checked}) pressed: send(view) unless it is greyed. */
    _onPress(name, viewOf, send) {
        if (!this._fresh(name)) {
            return;
        }
        /* the HMI flipped the tick itself: write the backend's value again */
        delete this._written[`${name}:checked`];
        const view = viewOf(this._client.state);
        if (!view.available) {
            logger.info(`${name} pressed while unavailable; ignored`);
            this._render();
            return;
        }
        const id = send(view);
        logger.info(`${name} set ${!view.checked} (id ${id})`);
    }

    /* A seat's checkbox for one easyExit field (saveAllAxes, rearBlock, returnIfMoved): sets that seat's field to the opposite. */
    _onSeatBox(name, seat, field, viewOf) {
        this._onPress(name, viewOf, (view) => {
            const fields = {};
            fields[field] = !view.checked;
            return this._client.setEasyExit(seatFields(seat, fields));
        });
    }

    /* A step mode row pressed: sets that mode unless it is the current one; a press on a
     * ticked or greyed row sends nothing and the backend's tick is written back. */
    _onStep(name, index) {
        if (!this._fresh(name)) {
            return;
        }
        /* the HMI flipped the tick itself: write the backend's value again */
        delete this._written[`${name}:checked`];
        const mode = STEPS[index];
        const view = stepsView(this._client.state);
        if (!view.available || !mode) {
            logger.info(`${name} pressed while unavailable; ignored`);
            this._render();
            return;
        }
        if (index === view.selected) {
            logger.info(`${name} pressed while already selected; ignored`);
            this._render();
            return;
        }
        const id = this._client.setSteps(mode);
        logger.info(`set rollerRemap steps ${mode} (id ${id})`);
    }

    /* A press is taken once per dedupe window, PRESS_DEDUPE_MS on the car (action and userEvent may both come). */
    _fresh(name) {
        const now = Date.now();
        if (now - (this._lastPress[name] || 0) < this._dedupeMs) {
            return false;
        }
        this._lastPress[name] = now;
        return true;
    }

    /* A seat's exit position rows, with its last save's refusal. */
    _exitView(state, seat) {
        return exitPositionView(state, this._saveErrors[seat], seat);
    }

    /* A choice picked in one of a seat's exit position lists: set that seat's easyExit field to it. viewKey: the list's part of _exitView. */
    _onPick(name, item, values, field, viewKey, seat) {
        if (!this._fresh(name)) {
            return;
        }
        delete this._written[`${name}:selected`];
        const value = values[Number(item)];
        if (!this._exitView(this._client.state, seat)[viewKey].available || !value) {
            logger.info(`${name} item ${item} picked while unavailable or unknown; ignored`);
            this._render();
            return;
        }
        const fields = {};
        fields[field] = value;
        const id = this._client.setEasyExit(seatFields(seat, fields));
        logger.info(`set easyExit ${seat} ${field} ${value} (id ${id})`);
    }

    _onSave(seat) {
        if (!this._fresh(SEATS[seat].save) || !this._exitView(this._client.state, seat).save.available) {
            return;
        }
        this._saveErrors[seat] = '';
        this._saveSeat = seat;
        this._saveId = this._client.saveExitPosition(seat);
        logger.info(`saveExitPosition ${seat} (id ${this._saveId})`);
        this._render();
    }

    _onReply(msg) {
        if (this._saveId === null || msg.id !== this._saveId) {
            return;
        }
        this._saveId = null;
        this._saveErrors[this._saveSeat] = msg.ok ? '' : String(msg.error || 'refused');
        this._render();
    }

    _render() {
        if (!this._rhmiReady) {
            return;
        }
        const state = this._client.state;
        const master = masterView(state);
        this._renderBox(MASTER_NAME, master);
        this._renderLine(MASTER_STATUS_NAME, master.status, master.status !== '');
        this._renderPane(MASTER_NAME, paneText(master.live, HELP.master));
        const roller = rollerView(state);
        this._renderBox(ROLLER_NAME, roller);
        this._renderStatusRow(ROLLER_NAME, ROLLER_LABEL, roller);
        this._renderPane(ROLLER_NAME, paneText(roller.live, HELP.roller));
        const entry = stepsEntryView(state);
        this._renderEnabled(STEPS_ENTRY_NAME, entry.available);
        this._renderStatusRow(STEPS_ENTRY_NAME, STEPS_ENTRY_LABEL, entry);
        this._renderPane(STEPS_ENTRY_NAME, paneText(entry.live, HELP.stepsEntry));
        const steps = stepsView(state);
        STEP_NAMES.forEach((name, i) => {
            this._renderBox(name, { available: steps.available, checked: i === steps.selected });
            this._renderPane(name, HELP.stepModes[i]);
        });
        const press = pressMutesView(state);
        this._renderBox(PRESS_NAME, press);
        this._renderStatusRow(PRESS_NAME, PRESS_LABEL, press);
        this._renderPane(PRESS_NAME, paneText(press.live, HELP.press));
        Object.keys(SEATS).forEach((seat) => this._renderSeat(seat, state));
    }

    /* One seat page's rows. */
    _renderSeat(seat, state) {
        const s = SEATS[seat];
        const on = s.view(state);
        this._renderBox(s.on, on);
        this._renderStatusRow(s.on, EASY_EXIT_LABEL, on);
        this._renderPane(s.on, paneText(on.live, ''));
        const ep = this._exitView(state, seat);
        this._renderChoices(s.mode, ep.mode);
        this._renderPane(s.mode, HELP.mode);
        this._renderChoices(s.back, ep.moveBack);
        this._renderVisible(s.back, ep.moveBack.visible);
        this._renderPane(s.back, HELP.moveBack);
        this._renderEnabled(s.save, ep.save.available);
        this._renderVisible(s.save, ep.save.visible);
        this._renderLine(s.saved, ep.saved.text, ep.saved.visible);
        this._renderPane(s.save, paneText(ep.saved.live, HELP.save));
        this._renderBox(s.all, ep.allAxes);
        this._renderVisible(s.all, ep.allAxes.visible);
        this._renderPane(s.all, HELP.allAxes);
        this._renderBox(s.rear, rearBlockView(state, seat));
        this._renderPane(s.rear, HELP.rearBlock);
        this._renderBox(s.ret, returnIfMovedView(state, seat));
        this._renderPane(s.ret, HELP.returnIfMoved[seat]);
    }

    /* A status row's text: its short label and short word at half width, its long label and long status at full width. */
    _renderStatusRow(name, label, view) {
        this._renderText(name, this._half ? withStatus(label, view.short)
            : withStatus(LONG_LABELS[label] || label, view.status));
    }

    /* A row's pane text (half width only). */
    _renderPane(name, text) {
        if (!this._half) {
            return;
        }
        const pane = this._components[paneOf(name)];
        this._write(`${paneOf(name)}:text`, text, (v) => pane.setValue(0, 'Description', v, 'Text'));
    }

    /* A list of choices (a value list or drop-down) has no setEnabled or setVisible in
     * the oap-sdk, only the properties; its choice is the component's SelectedItem cell. */
    _renderChoices(name, view) {
        const list = this._components[name];
        this._renderEnabled(name, view.available);
        this._write(`${name}:selected`, view.selected, (v) => list.setValue('SelectedItem', v, 'UInt'));
    }

    _renderEnabled(name, available) {
        const c = this._components[name];
        this._write(`${name}:enabled`, available, (v) =>
            (c.setEnabled ? c.setEnabled(v) : c.setProperty('Enabled', v ? 1 : 0, 'UInt')));
    }

    /* A checkbox's greying and tick from its view ({available, checked}). */
    _renderBox(name, view) {
        const box = this._components[name];
        this._renderEnabled(name, view.available);
        this._write(`${name}:checked`, view.checked, (v) => box.setValue(0, 'eParam_RowSelected', v, 'Bool'));
    }

    /* A line under a row (a label), full width only: its text, and whether it shows. */
    _renderLine(name, text, visible) {
        if (this._half) {
            return;
        }
        const line = this._components[name];
        this._write(`${name}:text`, text, (v) => line.setValue(0, 'Text', v, 'Text'));
        this._renderVisible(name, visible);
    }

    /* Whether a row shows. */
    _renderVisible(name, visible) {
        const c = this._components[name];
        this._write(`${name}:visible`, visible, (v) =>
            (c.setVisible ? c.setVisible(v) : c.setProperty('Visible', v ? 1 : 0, 'UInt')));
    }

    /* A row's own text (a status row: its label and status). */
    _renderText(name, text) {
        const c = this._components[name];
        this._write(`${name}:text`, text, (v) => c.setValue(0, 'Text', v, 'Text'));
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

module.exports = { AutomationsApp, STATE_NAME, PAGES, ENTRIES, SEATS };
