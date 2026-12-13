// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: the control socket of docs/automations-protocol.md (Unix stream socket, newline-
// delimited JSON, mode 0666). Node 8 compatible.
'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const settingsLib = require('./settings');

const MAX_LINE = 64 * 1024;
const COALESCE_MS = 100;

// handlers: { getState() -> object, set(feature, enabled) -> null | error string,
//             setAcceleration(level) -> null | error string }
class ControlServer {
  constructor(opts) {
    this.socketPath = opts.socketPath;
    this.h = opts.handlers;
    this.log = opts.log || function () {};
    this.clients = [];
    this.server = null;
    this.lastBroadcast = 0;
    this.pending = null;
  }

  listen(cb) {
    settingsLib.mkdirp(path.dirname(this.socketPath));
    try { fs.unlinkSync(this.socketPath); } catch (e) { /* none */ }
    this.server = net.createServer((sock) => this.onClient(sock));
    this.server.on('error', (e) => this.log('server: ' + e.message));
    this.server.listen(this.socketPath, () => {
      try { fs.chmodSync(this.socketPath, 0o666); } catch (e) { this.log('server: chmod: ' + e.message); }
      this.log('server: listening on ' + this.socketPath);
      if (cb) cb();
    });
  }

  close(cb) {
    if (this.pending) { clearTimeout(this.pending); this.pending = null; }
    this.clients.forEach((c) => c.destroy());
    this.clients = [];
    if (!this.server) { if (cb) cb(); return; }
    this.server.close(() => {
      try { fs.unlinkSync(this.socketPath); } catch (e) { /* gone */ }
      if (cb) cb();
    });
  }

  write(sock, obj) {
    if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n');
  }

  stateLine() { return { state: this.h.getState() }; }

  onClient(sock) {
    this.clients.push(sock);
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) this.onLine(sock, line);
      }
      if (buf.length > MAX_LINE) { this.log('server: line too long, dropped'); buf = ''; }
    });
    const gone = () => {
      const k = this.clients.indexOf(sock);
      if (k >= 0) this.clients.splice(k, 1);
    };
    sock.on('close', gone);
    sock.on('error', gone);
    this.write(sock, this.stateLine());
  }

  onLine(sock, line) {
    let msg;
    try { msg = JSON.parse(line); } catch (e) {
      this.log('server: ignored a line that is not JSON: ' + line.slice(0, 200));
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      this.log('server: ignored a line that is not a JSON object');
      return;
    }
    const reply = function (ok, error) {
      const r = { ok: ok };
      if (msg.id !== undefined) r.id = msg.id;
      if (!ok) r.error = error;
      return r;
    };
    if (msg.cmd === 'get') {
      this.write(sock, this.stateLine());
      this.write(sock, reply(true));
    } else if (msg.cmd === 'set') {
      if (msg.feature !== 'rollerRemap' && msg.feature !== 'master') { this.write(sock, reply(false, 'unknown feature')); return; }
      const hasAccel = msg.acceleration !== undefined;
      if (hasAccel && msg.feature !== 'rollerRemap') { this.write(sock, reply(false, 'acceleration is a rollerRemap setting')); return; }
      if (hasAccel && settingsLib.LEVELS.indexOf(msg.acceleration) < 0) {
        this.write(sock, reply(false, 'acceleration must be one of ' + settingsLib.LEVELS.join(', ')));
        return;
      }
      if (msg.enabled === undefined && !hasAccel) { this.write(sock, reply(false, 'enabled must be true or false')); return; }
      if (msg.enabled !== undefined && typeof msg.enabled !== 'boolean') { this.write(sock, reply(false, 'enabled must be true or false')); return; }
      let err = hasAccel ? this.h.setAcceleration(msg.acceleration) : null;
      if (!err && msg.enabled !== undefined) err = this.h.set(msg.feature, msg.enabled);
      this.write(sock, err ? reply(false, err) : reply(true));
      this.changed();
    } else {
      this.write(sock, reply(false, 'unknown command'));
    }
  }

  // The whole state to every client, at most every COALESCE_MS.
  changed() {
    if (this.pending) return;
    const wait = Math.max(0, this.lastBroadcast + COALESCE_MS - Date.now());
    this.pending = setTimeout(() => {
      this.pending = null;
      this.lastBroadcast = Date.now();
      const s = this.stateLine();
      this.clients.forEach((c) => this.write(c, s));
    }, wait);
  }
}

module.exports = { ControlServer: ControlServer };
