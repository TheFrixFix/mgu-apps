// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * Client of the Automations backend (docs/automations-protocol.md): a Unix
 * stream socket speaking newline-delimited JSON. Connects at start and,
 * while the socket is missing or closed, tries again every 2 s.
 *
 * Events: 'state' (the whole state object, or null when the connection is
 * gone), 'reply' (a command's {ok, id, error}).
 */
const EventEmitter = require('events');
const net = require('net');

const DEFAULT_SOCKET = '/run/automations/ctl.sock';
const RECONNECT_MS = 2000;
const MAX_LINE = 65536;

class BackendClient extends EventEmitter {
    constructor(opts) {
        super();
        const o = opts || {};
        this.socketPath = o.socketPath || process.env.AUTOMATIONS_SOCKET || DEFAULT_SOCKET;
        /* AUTOMATIONS_RECONNECT_MS: a shorter retry, for the bench test only (tools/test.js); unset on the car */
        this.reconnectMs = o.reconnectMs || Number(process.env.AUTOMATIONS_RECONNECT_MS) || RECONNECT_MS;
        this.log = o.log || { info() {}, warn() {} };
        this.state = null;
        this._sock = null;
        this._timer = null;
        this._buf = '';
        this._nextId = 1;
        this._stopped = true;
    }

    start() {
        if (!this._stopped) {
            return;
        }
        this._stopped = false;
        this._connect();
    }

    stop() {
        this._stopped = true;
        clearTimeout(this._timer);
        this._timer = null;
        if (this._sock) {
            this._sock.destroy();
            this._sock = null;
        }
        this._setState(null);
    }

    connected() {
        return !!(this._sock && this._sock.automationsOpen);
    }

    /* Sends {"cmd":"set",...}; returns its id, or null while not connected. */
    set(feature, enabled) {
        return this._send({ cmd: 'set', id: this._nextId++, feature: feature, enabled: !!enabled });
    }

    /* Sends {"cmd":"set","feature":"rollerRemap","acceleration":level}; its id, or null while not connected. */
    setAcceleration(level) {
        return this._send({ cmd: 'set', id: this._nextId++, feature: 'rollerRemap', acceleration: level });
    }

    /* Sends {"cmd":"set","feature":"rollerRemap","doubleSteps":on}; its id, or null while not connected. */
    setDoubleSteps(on) {
        return this._send({ cmd: 'set', id: this._nextId++, feature: 'rollerRemap', doubleSteps: on });
    }

    /* Sends {"cmd":"set","feature":"rollerRemap","pressMutes":on}; its id, or null while not connected. */
    setPressMutes(on) {
        return this._send({ cmd: 'set', id: this._nextId++, feature: 'rollerRemap', pressMutes: on });
    }

    /* Sends {"cmd":"set","feature":"easyExit",...fields} (exitMode, moveBack, saveAllAxes, rearBlock,
     * returnIfMoved, or passenger: { enabled, exitMode, moveBack, saveAllAxes }); its id, or null. */
    setEasyExit(fields) {
        return this._send(Object.assign({ cmd: 'set', id: this._nextId++, feature: 'easyExit' }, fields));
    }

    /* Sends {"cmd":"saveExitPosition","seat":"driver"|"passenger"}: the backend reads that seat and saves it as
     * the Fixed exit position. */
    saveExitPosition(seat) {
        return this._send({ cmd: 'saveExitPosition', id: this._nextId++, seat: seat === 'passenger' ? 'passenger' : 'driver' });
    }

    get() {
        return this._send({ cmd: 'get', id: this._nextId++ });
    }

    _send(obj) {
        if (!this.connected()) {
            return null;
        }
        this._sock.write(JSON.stringify(obj) + '\n');
        return obj.id;
    }

    _connect() {
        this._timer = null;
        if (this._stopped) {
            return;
        }
        const sock = net.createConnection(this.socketPath);
        this._sock = sock;
        this._buf = '';
        sock.setEncoding('utf8');
        sock.on('connect', () => {
            sock.automationsOpen = true;
            this.log.info(`backend connected: ${this.socketPath}`);
        });
        sock.on('data', (chunk) => this._onData(chunk));
        sock.on('error', (err) => {
            if (sock.automationsOpen) {
                this.log.warn(`backend socket error: ${err.message}`);
            }
        });
        sock.on('close', () => {
            const wasOpen = sock.automationsOpen;
            sock.automationsOpen = false;
            if (this._sock !== sock) {
                return;
            }
            this._sock = null;
            if (wasOpen) {
                this.log.info('backend connection closed');
            }
            this._setState(null);
            if (!this._stopped) {
                this._timer = setTimeout(() => this._connect(), this.reconnectMs);
            }
        });
    }

    _onData(chunk) {
        this._buf += chunk;
        let nl;
        while ((nl = this._buf.indexOf('\n')) >= 0) {
            const line = this._buf.slice(0, nl).trim();
            this._buf = this._buf.slice(nl + 1);
            if (line) {
                this._onLine(line);
            }
        }
        if (this._buf.length > MAX_LINE) {
            this.log.warn('backend line too long; dropped');
            this._buf = '';
        }
    }

    _onLine(line) {
        let msg;
        try {
            msg = JSON.parse(line);
        } catch (e) {
            this.log.warn(`backend sent a line that is not JSON: ${line.slice(0, 120)}`);
            return;
        }
        if (msg && msg.state && typeof msg.state === 'object') {
            if (msg.state.version !== 1) {
                this.log.warn(`backend state version ${msg.state.version}, expected 1`);
            }
            this._setState(msg.state);
        } else if (msg && typeof msg.ok === 'boolean') {
            if (!msg.ok) {
                this.log.warn(`backend refused command ${msg.id}: ${msg.error}`);
            }
            this.emit('reply', msg);
        }
    }

    _setState(state) {
        if (state === null && this.state === null) {
            return;
        }
        this.state = state;
        this.emit('state', state);
    }
}

module.exports = { BackendClient, DEFAULT_SOCKET, RECONNECT_MS };
