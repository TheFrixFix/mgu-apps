// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit decision log (both shadow and live modes): the log file and the car-signal change tracker for it. The
// log is appended, one ISO wall-clock line per entry, and bounded at 256 KB by rotating to one .1 file. Entries can
// be buffered while a move runs and flushed when it ends. A failed write never throws (the shell logs the first
// failure and goes on). Node 8 compatible.
'use strict';

const fs = require('fs');
const path = require('path');
const P = require('./protocol');
const signals = require('./signals');

const DEFAULT_MAX_BYTES = 256 * 1024;

function mkdirp(dir) {
  if (!dir || fs.existsSync(dir)) return;
  mkdirp(path.dirname(dir));
  fs.mkdirSync(dir, 0o755);
}

class DecisionLog {
  // opts: { file, maxBytes, now (wall ms; tests), log (warn) }
  constructor(opts) {
    this.file = opts.file;
    this.maxBytes = opts.maxBytes || DEFAULT_MAX_BYTES;
    this.now = opts.now || function () { return Date.now(); };
    this.log = opts.log || function () {};
    this.buffering = false;
    this.buffer = [];
    this.warned = false;
  }

  line(text) {
    return new Date(this.now()).toISOString() + ' ' + String(text).replace(/[\r\n]+/g, ' ');
  }

  write(text) {
    const line = this.line(text);
    if (this.buffering) { this.buffer.push(line); return; }
    this.append([line]);
  }

  // On: entries wait in memory. Off: the buffered entries are written, in order.
  setBuffering(on) {
    on = !!on;
    if (on === this.buffering) return;
    this.buffering = on;
    if (!on) this.flush();
  }

  flush() {
    if (!this.buffer.length) return;
    const lines = this.buffer;
    this.buffer = [];
    this.append(lines);
  }

  append(lines) {
    const data = lines.map((l) => l + '\n');
    try {
      mkdirp(path.dirname(this.file));
      let size = 0;
      try { size = fs.statSync(this.file).size; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      data.forEach((s) => {
        let bytes = Buffer.byteLength(s);
        if (size > 0 && size + bytes > this.maxBytes) {
          try {
            try { fs.unlinkSync(this.file + '.1'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
            fs.renameSync(this.file, this.file + '.1');
            size = 0;
          } catch (e) {
            // .1 cannot be replaced (or the file cannot be renamed): start a fresh file so it stays bounded
            fs.writeFileSync(this.file, '');
            size = 0;
          }
        }
        if (bytes > this.maxBytes) {
          s = s.slice(0, Math.max(0, this.maxBytes - 1)) + '\n';
          bytes = Buffer.byteLength(s);
        }
        fs.appendFileSync(this.file, s, { mode: 0o644 });
        size += bytes;
      });
      this.warned = false;
    } catch (e) {
      if (!this.warned) {
        this.warned = true;
        try { this.log('easy exit decision log: cannot write ' + this.file + ': ' + e.message); } catch (e2) { /* never */ }
      }
    }
  }
}

const COND_NAME = { 8: 'ready', 10: 'driving', 12: 'ending', 5: 'residing', 3: 'standby' };
const GEAR_NAME = { 1: 'N', 2: 'R', 3: 'P', 5: 'D' };
const BELT_NAME = { 0: 'unbuckled', 1: 'buckled', 2: 'no seat', 3: 'unknown' };

// Tracks the car signals the state machine decides on and returns one text per change. Periodic repeats with the
// same value are ignored; speed is logged only when it crosses the 0.5 km/h standing threshold (or first heard).
class SignalTracker {
  constructor() {
    this.car = signals.init();
    this.seen = {};
    this.prev = {};
  }

  change(key, value, text) {
    if (this.seen[key] && this.prev[key] === value) return null;
    this.seen[key] = true;
    this.prev[key] = value;
    return text;
  }

  update(line) {
    const msg = P.parseLine(line);
    if (!msg || msg.type !== 'ev') return [];
    signals.onEvent(this.car, msg, 0);
    const out = [];
    const add = (s) => { if (s) out.push(s); };
    if (msg.key === P.EV.cond) {
      const v = this.car.cond;
      add(this.change('cond', v, 'signal condition ' + (v === null ? 'unknown' : v + ' (' + (COND_NAME[v] || 'unknown') + ')')));
    } else if (msg.key === P.EV.gear) {
      const v = this.car.gear;
      add(this.change('gear', v, 'signal gear ' + (v === null ? 'unknown' : v + ' (' + (GEAR_NAME[v] || 'unknown') + ')')));
    } else if (msg.key === P.EV.speed) {
      const st = this.car.speedKmh === null ? 'unknown' : (this.car.speedKmh < 0.5 ? 'standing' : 'rolling');
      const text = st === 'unknown' ? 'signal speed unknown' : 'signal speed ' + this.car.speedKmh + ' km/h (' + st + ')';
      add(this.change('speed', st, text));
    } else if (msg.key === P.EV.belt) {
      const dr = this.car.beltDR, rl = this.car.beltRL;
      add(this.change('beltDR', dr, 'signal belt driver ' + (dr === null ? 'unknown' : dr + ' (' + (BELT_NAME[dr] || 'unknown') + ')')));
      add(this.change('beltRL', rl, 'signal belt rear-left ' + (rl === null ? 'unknown' : rl + ' (' + (BELT_NAME[rl] || 'unknown') + ')')));
    } else if (msg.key === P.EV.door) {
      const v = this.car.doorDR;
      add(this.change('doorDR', v, 'signal door driver ' + (v === null ? 'unknown' : v)));
    } else if (msg.key === P.EV.remote) {
      const v = this.car.remoteStart;
      add(this.change('remoteStart', v, 'signal remote start ' + (v === null ? 'unknown' : v ? 'active' : 'off')));
    } else if (msg.key === P.EV.brake) {
      const v = this.car.brake;
      add(this.change('brake', v, 'signal parking brake ' + (v === null ? 'unknown' : v)));
    }
    return out;
  }
}

module.exports = { DecisionLog: DecisionLog, SignalTracker: SignalTracker, DEFAULT_MAX_BYTES: DEFAULT_MAX_BYTES };
