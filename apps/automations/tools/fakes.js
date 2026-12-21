// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu (fake-SDK approach of apps/robertn_waze_cluster/tools/test_page.js and fakes.js, robertnisipeanu/idrive-apps)
'use strict';
/**
 * Test stand-ins.
 *
 * FakeBackend: the Automations backend's control socket, with the master
 * switch (feature sets refused with "master off" while it is off), rollerRemap
 * and easyExit including its nested passenger part and saveExitPosition's
 * seat (pushFeature changes any feature's part of the state)
 * (docs/automations-protocol.md). Sends the whole state on connect and after
 * each change; answers get/set; keeps every line received in `received`.
 *
 * fakeSdk(ui): a fake oap-sdk (OnlineApp, logging) whose RhmiApplication is
 * built from the shipped uiDescription.json; each component records what
 * the app writes (enabled, visible, cells) and can be pressed; a state can
 * be shown or left (hmiVisible, its visible event).
 * fakeSdk(ui, appDescription, { startReason, lastUuid }): the start as the
 * app manager gives it (--startReason, the last executed entry point);
 * `calls` records registerActive, initialized, registerHmiVisible,
 * unregisterHmiVisible, registerInactive in order.
 *
 *   node tools/fakes.js [socket]   runs a FakeBackend for desk tests
 */
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');

class FakeBackend extends EventEmitter {
    constructor(socketPath, state) {
        super();
        this.socketPath = socketPath;
        this.state = state || { version: 1, rollerRemap: { enabled: false, status: 'off', detail: '' } };
        if (!this.state.master) this.state.master = { enabled: true, hookLoaded: true, restartNeeded: false };
        this.received = [];
        this.clients = new Set();
    }

    listen() {
        try { fs.unlinkSync(this.socketPath); } catch (e) { /* none */ }
        this.server = net.createServer((sock) => this._client(sock));
        return new Promise((resolve) => this.server.listen(this.socketPath, resolve));
    }

    _client(sock) {
        this.clients.add(sock);
        sock.setEncoding('utf8');
        let buf = '';
        sock.on('data', (d) => {
            buf += d;
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                this._line(sock, line);
            }
        });
        sock.on('close', () => this.clients.delete(sock));
        sock.on('error', () => {});
        this._send(sock, { state: this.state });
        this.emit('client');
    }

    _line(sock, line) {
        this.received.push(line);
        this.emit('line', line);
        let m;
        try { m = JSON.parse(line); } catch (e) { return; }
        if (m.cmd === 'get') {
            this._send(sock, { state: this.state });
            this._send(sock, { ok: true, id: m.id });
        } else if (m.cmd === 'set' && m.feature === 'master') {
            this._send(sock, { ok: true, id: m.id });
            const loaded = this.state.master.hookLoaded;
            const r = this.state.rollerRemap;
            this.push({ status: !m.enabled ? 'master-off' : (!r.enabled ? 'off' : (loaded ? 'starting' : 'no-hook')) },
                { enabled: m.enabled, hookLoaded: loaded, restartNeeded: m.enabled && !loaded });
        } else if (m.cmd === 'set' && m.feature === 'easyExit') {
            if (!this.state.master.enabled) {
                this._send(sock, { ok: false, id: m.id, error: 'master off' });
                return;
            }
            this._send(sock, { ok: true, id: m.id });
            const patch = {};
            ['exitMode', 'moveBack', 'saveAllAxes', 'rearBlock', 'returnIfMoved'].forEach((k) => { if (m[k] !== undefined) patch[k] = m[k]; });
            if (m.enabled !== undefined) Object.assign(patch, { enabled: m.enabled, status: m.enabled ? 'starting' : 'off', detail: '' });
            if (m.passenger !== undefined && m.passenger && typeof m.passenger === 'object') {
                const cur = (this.state.easyExit && this.state.easyExit.passenger) || {};
                const pp = Object.assign({}, cur, m.passenger);
                if (m.passenger.enabled !== undefined) Object.assign(pp, { status: m.passenger.enabled ? 'starting' : 'off', detail: '' });
                patch.passenger = pp;
            }
            this.pushFeature('easyExit', patch);
        } else if (m.cmd === 'saveExitPosition') {
            /* the seat as the fake has it: fore-aft and height, all four with saveAllAxes */
            if (this.refuseSave) {
                this._send(sock, { ok: false, id: m.id, error: this.refuseSave });
                return;
            }
            this._send(sock, { ok: true, id: m.id });
            const which = m.seat === 'passenger' ? 'passenger' : 'driver';
            const seat = which === 'passenger' ? { SLV: 33100, SHV: 32600, LNV: 32600, SNV: 32800 } : { SLV: 33000, SHV: 32700, LNV: 32500, SNV: 32700 };
            const sec = which === 'passenger' ? (this.state.easyExit && this.state.easyExit.passenger) : this.state.easyExit;
            const all = sec && sec.saveAllAxes;
            const pos = all ? seat : { SLV: seat.SLV, SHV: seat.SHV };
            if (which === 'passenger') {
                this.pushFeature('easyExit', { passenger: Object.assign({}, sec || {}, { exitPosition: pos }) });
            } else {
                this.pushFeature('easyExit', { exitPosition: pos });
            }
        } else if (m.cmd === 'set' && m.feature === 'rollerRemap' && !this.state.master.enabled) {
            this._send(sock, { ok: false, id: m.id, error: 'master off' });
        } else if (m.cmd === 'set' && m.feature === 'rollerRemap' && m.acceleration !== undefined) {
            if (['off', 'low', 'medium'].indexOf(m.acceleration) < 0) {
                this._send(sock, { ok: false, id: m.id, error: 'acceleration must be one of off, low, medium' });
                return;
            }
            this._send(sock, { ok: true, id: m.id });
            const r = this.state.rollerRemap;
            this.push({ acceleration: m.acceleration, accelerationApplied: r.status === 'active' ? m.acceleration : null });
        } else if (m.cmd === 'set' && m.feature === 'rollerRemap' && m.doubleSteps !== undefined) {
            this._send(sock, { ok: true, id: m.id });
            this.push({ doubleSteps: m.doubleSteps });
        } else if (m.cmd === 'set' && m.feature === 'rollerRemap' && m.pressMutes !== undefined) {
            this._send(sock, { ok: true, id: m.id });
            this.push({ pressMutes: m.pressMutes });
        } else if (m.cmd === 'set' && m.feature === 'rollerRemap') {
            this._send(sock, { ok: true, id: m.id });
            const r = this.state.rollerRemap;
            this.push({ enabled: m.enabled, status: m.enabled ? 'starting' : 'off', detail: r.detail });
        } else {
            this._send(sock, { ok: false, id: m.id, error: m.cmd === 'set' ? 'unknown feature' : 'unknown command' });
        }
    }

    /* Changes rollerRemap (and master) and pushes the whole state to every client. */
    push(roller, master) {
        this.state = Object.assign({}, this.state, { version: 1, master: Object.assign({}, this.state.master, master),
            rollerRemap: Object.assign({}, this.state.rollerRemap, roller) });
        this.clients.forEach((s) => this._send(s, { state: this.state }));
    }

    /* Changes one feature's part of the state (e.g. easyExit) and pushes the whole state. */
    pushFeature(name, patch) {
        this.state = Object.assign({}, this.state);
        this.state[name] = Object.assign({}, this.state[name], patch);
        this.clients.forEach((s) => this._send(s, { state: this.state }));
    }

    _send(sock, obj) {
        sock.write(JSON.stringify(obj) + '\n');
    }

    close() {
        this.clients.forEach((s) => s.destroy());
        this.clients.clear();
        return new Promise((resolve) => this.server.close(() => resolve()));
    }
}

class FakeComponent extends EventEmitter {
    constructor(id, desc) {
        super();
        this.id = id;
        this.name = desc.name;
        this.type = desc.type;
        const p = desc.properties || {};
        this.enabled = !p.Enabled || p.Enabled.value !== 0;
        this.visible = !p.Visible || p.Visible.value === 1;
        this.rows = JSON.parse(JSON.stringify(desc.rows || [])).map((r) => {
            const o = {};
            Object.keys(r).forEach((k) => { o[k] = r[k].value; });
            return o;
        });
        this.cells = {};
        Object.keys(desc.cells || {}).forEach((k) => { this.cells[k] = desc.cells[k].value; });
        this.writes = [];
        /* the oap-sdk's DropDown and ValueList: no setEnabled or setVisible, only setProperty;
         * the choice is the component cell SelectedItem, moved by the HMI itself */
        if (this.type === 'dropDownMenu' || this.type === 'valueList') {
            this.setEnabled = this.setVisible = undefined;
        }
    }
    getId() { return this.id; }
    setEnabled(v) { this.enabled = !!v; this.writes.push(['enabled', !!v]); return Promise.resolve(); }
    setVisible(v) { this.visible = !!v; this.writes.push(['visible', !!v]); return Promise.resolve(); }
    setProperty(name, value) {
        const field = { Enabled: 'enabled', Visible: 'visible' }[name];
        if (!field) throw new Error(`setProperty ${name}`);
        this[field] = value === 1;
        this.writes.push([field, this[field]]);
        return Promise.resolve();
    }
    /* setValue(row, cell, value, type) for a row; setValue(cell, value, type) for a component cell */
    setValue(...args) {
        if (typeof args[0] === 'string') {
            this.cells[args[0]] = args[1];
            this.writes.push([args[0], args[1]]);
        } else {
            this.rows[args[0]][args[1]] = args[2];
            this.writes.push([args[1], args[2]]);
        }
        return Promise.resolve();
    }
    /* an item of a drop-down or value list picked, as the HMI delivers it: the HMI moves the choice first */
    pick(row) {
        this.cells.SelectedItem = row;
        this.emit('action', { row });
    }
    /* the chosen item's text as the closed row shows it: a value list's is ItemSelectionText, which the HMI leaves
     * empty unless the app sends it */
    value() {
        const item = this.rows[this.cells.SelectedItem] || {};
        return (this.type === 'valueList' ? item.ItemSelectionText : item.ItemText) || '';
    }
    /* a drop-down or value list as it shows, closed: "Name: item" */
    shown() { return `${this.cells.HeaderText}: ${this.value()}`; }
    /* a preview's text (the pane of the row that names it) */
    description() { return this.rows[0] && this.rows[0].Description; }
    /* As oap-sdk 4.20.2: a state's updateResources is what sends its components' rows and fixed texts to the
     * HMI; a page opened without it is blank (seen on the car, visit 6). A value written before it is lost
     * under the starting values: kept in early. */
    updateResources() {
        return new Promise((resolve) => setImmediate(() => {
            this.drawn = true;
            (this.children || []).forEach((c) => { c.drawn = true; c.early = c.writes.length; });
            resolve();
        }));
    }
    /* a controller press as the HMI delivers it: a checkbox flips its own tick */
    press() {
        if (this.type === 'checkBox') this.rows[0].eParam_RowSelected = !this.rows[0].eParam_RowSelected;
        this.emit('action', {});
    }
    /* a state shown or left, as the HMI tells it: the state's visible event */
    hmiVisible(visible) { this.emit('visible', { visible: !!visible }); }
    text() { return this.rows[0] && this.rows[0].Text; }
    checked() { return !!this.rows[0].eParam_RowSelected; }
}

function fakeSdk(ui, appDescription, opts) {
    const o = opts || {};
    const calls = [];
    const logs = [];
    const holder = {};
    const logger = {};
    ['info', 'warn', 'error', 'debug'].forEach((l) => { logger[l] = (msg) => logs.push(`${l} ${msg}`); });
    const byName = {};
    Object.keys(ui.containers).forEach((cid) => {
        const c = ui.containers[cid];
        const state = new FakeComponent(cid, { name: c.name, type: c.type });
        byName[c.name] = state;
        state.children = Object.keys(c.components).map((id) => {
            byName[c.components[id].name] = new FakeComponent(id, c.components[id]);
            return byName[c.components[id].name];
        });
    });
    const rhmi = new EventEmitter();
    rhmi.getByName = (n) => byName[n];
    rhmi.mapped = [];
    rhmi.opened = [];
    rhmi.mapEntryState = (uuid, st) => { rhmi.mapped.push([uuid, st.name]); return Promise.resolve(); };
    rhmi.openedStates = [];
    rhmi.openState = (name) => { rhmi.openedStates.push(name); calls.push(`openState ${name}`); return Promise.resolve(); };
    rhmi.openEntryState = (uuid) => { rhmi.opened.push(uuid); calls.push(`openEntryState ${uuid}`); return Promise.resolve(); };
    const entryPoints = appDescription.application.entryPoints.map((d) => ({
        availability: null,
        getDescription: () => d,
        init: () => Promise.resolve(),
        setAvailability(a) { this.availability = a; return Promise.resolve(); }
    }));

    class OnlineApp extends EventEmitter {
        constructor() {
            super();
            this.rhmiApplication = rhmi;
            this.appDescription = appDescription;
            this._initialized = false;
            this._appStatusService = {};
            this.startReason = o.startReason || 'UNKNOWN';
            this.lastExecutedEntryPointUuid = o.lastUuid || null;
            holder.app = this;
        }
        /* as oap-sdk 4.20.2's start(): it binds its own private methods, so an app that overwrote one fails here */
        start() {
            this._oapControllerListener = { getsTerminated: this._shutdown.bind(this), error: this._error.bind(this) };
            setImmediate(() => this.emit('initialized'));
            return Promise.resolve();
        }
        _shutdown() { return Promise.resolve(); }
        _error() {}
        initialized() { calls.push('initialized'); this._initialized = true; this.emit('test:ready'); return Promise.resolve(); }
        getVisibilityData() { return o.startReason ? { visible: true, reason: o.startReason, sourceUuid: o.lastUuid } : null; }
        getLastExecutedEntryPointUuid() { return this.lastExecutedEntryPointUuid || null; }
        registerActive() { calls.push('registerActive'); return Promise.resolve(); }
        registerInactive() { calls.push('registerInactive'); return Promise.resolve(); }
        registerHmiVisible() { calls.push('registerHmiVisible'); return Promise.resolve(); }
        unregisterHmiVisible() { calls.push('unregisterHmiVisible'); return Promise.resolve(); }
        getEntryPoints() { return entryPoints; }
        destroyBundles() { return Promise.resolve(); }
    }
    const modules = {
        'oap-sdk/src/core/OnlineApp.js': OnlineApp,
        'oap-sdk/src/logging/logging': { getSDKLogger: () => logger }
    };
    return { modules, rhmi, byName, entryPoints, logs, calls, logger, OnlineApp, holder };
}

module.exports = { FakeBackend, fakeSdk };

if (require.main === module) {
    const b = new FakeBackend(process.argv[2] || '/tmp/automations-ctl.sock');
    b.on('line', (l) => console.log(`<- ${l}`));
    b.listen().then(() => console.log(`fake backend on ${b.socketPath}`));
}
