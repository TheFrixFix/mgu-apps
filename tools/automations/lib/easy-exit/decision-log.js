// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit decision log (both shadow and live modes): the log file and the car-signal change tracker for it. The
// log is appended, one ISO wall-clock line per entry, and bounded at 256 KB by rotating to one .1 file. Entries can
// be buffered while a move runs and flushed when it ends. Lines that cannot be written (the car remounts its disk
// read-only around a sleep) wait in memory, bounded to MAX_FAILED_LINES (the oldest dropped, with a note saying how
// many), and are written in order with their original time stamps before the next line that can be written; nothing
// retries until the next write. A failed write never throws (the shell logs the first failure of a period and goes
// on). The roller remap's log (lib/roller-remap.js) is a second DecisionLog, with its own name and size. Node 8
// compatible.
'use strict';

const fs = require('fs');
const path = require('path');
const P = require('./protocol');
const signals = require('./signals');

const DEFAULT_MAX_BYTES = 256 * 1024;
const MAX_FAILED_LINES = 200;   // lines kept in memory while the log file cannot be written

function mkdirp(dir) {
  if (!dir || fs.existsSync(dir)) return;
  mkdirp(path.dirname(dir));
  fs.mkdirSync(dir, 0o755);
}

class DecisionLog {
  // opts: { file, maxBytes, now (wall ms; tests), log (warn), name (in the dropped-lines note and the warning;
  //   default: easy exit's) }
  constructor(opts) {
    this.file = opts.file;
    this.name = opts.name || 'decision log';
    this.title = opts.name || 'easy exit decision log';
    this.maxBytes = opts.maxBytes || DEFAULT_MAX_BYTES;
    this.now = opts.now || function () { return Date.now(); };
    this.log = opts.log || function () {};
    this.buffering = false;
    this.buffer = [];
    this.failed = [];       // lines that could not be written, oldest first, at most MAX_FAILED_LINES
    this.dropped = 0;       // failed lines dropped from the front of this.failed, to note when writing works again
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

  // A note for lines dropped from the front of the failed buffer: stamped as the oldest kept line so its place in
  // the file stays in order.
  marker(count, first) {
    const m = /^(\S+)/.exec(first || '');
    const stamp = m ? m[1] : new Date(this.now()).toISOString();
    return stamp + ' [' + this.name + ': ' + count + ' earlier line' + (count === 1 ? '' : 's') + ' dropped]';
  }

  // The oldest failed lines are dropped beyond MAX_FAILED_LINES; this.dropped counts them until noted in the file.
  retain(lines) {
    if (!lines.length) return;
    let all = this.failed.concat(lines);
    if (all.length > MAX_FAILED_LINES) {
      const drop = all.length - MAX_FAILED_LINES;
      all = all.slice(drop);
      this.dropped += drop;
    }
    this.failed = all;
  }

  append(lines) {
    let batch = lines;
    let hasMarker = false;
    if (this.failed.length) { batch = this.failed.concat(lines); this.failed = []; }
    if (this.dropped > 0) { batch = [this.marker(this.dropped, batch[0])].concat(batch); hasMarker = true; }
    let i = 0;
    try {
      mkdirp(path.dirname(this.file));
      let size = 0;
      try { size = fs.statSync(this.file).size; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      for (; i < batch.length; i++) {
        let s = batch[i] + '\n';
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
      }
      this.warned = false;
      this.dropped = 0;
    } catch (e) {
      // Keep what was not written, in order, for the next write to try again (the marker itself is not kept: if it
      // did not go out, this.dropped still counts; if it did, everything before it is on disk).
      if (hasMarker) {
        if (i > 0) { this.dropped = 0; this.retain(batch.slice(i)); }
        else this.retain(batch.slice(1));
      } else {
        this.retain(batch.slice(i));
      }
      if (!this.warned) {
        this.warned = true;
        try { this.log(this.title + ': cannot write ' + this.file + ': ' + e.message); } catch (e2) { /* never */ }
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
      const dr = this.car.beltDR, ps = this.car.beltPS, rl = this.car.beltRL, rr = this.car.beltRR, occ = this.car.occPS;
      const name = (v) => (v === null ? 'unknown' : v + ' (' + (BELT_NAME[v] || 'unknown') + ')');
      add(this.change('beltDR', dr, 'signal belt driver ' + name(dr)));
      add(this.change('beltPS', ps, 'signal belt passenger ' + name(ps)));
      add(this.change('beltRL', rl, 'signal belt rear-left ' + name(rl)));
      add(this.change('beltRR', rr, 'signal belt rear-right ' + name(rr)));
      add(this.change('occPS', occ, 'signal passenger occupancy ' + (occ === null ? 'unknown' : occ)));
    } else if (msg.key === P.EV.door) {
      const dr = this.car.doorDR, ps = this.car.doorPS;
      add(this.change('doorDR', dr, 'signal door driver ' + (dr === null ? 'unknown' : dr)));
      add(this.change('doorPS', ps, 'signal door passenger ' + (ps === null ? 'unknown' : ps)));
    } else if (msg.key === P.EV.remote) {
      const v = this.car.remoteStart;
      add(this.change('remoteStart', v, 'signal remote start ' + (v === null ? 'unknown' : v ? 'active' : 'off')));
    } else if (msg.key === P.EV.brake) {
      const v = this.car.brake;
      add(this.change('brake', v, 'signal parking brake ' + (v === null ? 'unknown' : v)));
    } else if (msg.key === P.EV.seat || msg.key === P.EV.seatPS) {
      const bytes = P.bytes(msg.hex);
      if (bytes.length >= 15) {
        const passenger = msg.key === P.EV.seatPS;
        const state = passenger ? this.car.seatPS : this.car.seatDR;
        const text = signals.switchText(bytes);
        const line = state === true ? 'signal seat switch held: ' + text
          : state === false ? 'signal seat switch released' : 'signal seat switch unknown: ' + text;
        add(this.change(passenger ? 'seatPS' : 'seatDR', state + '|' + text, (passenger ? 'passenger: ' : '') + line));
      }
    } else if (msg.key === P.EV.interlock || msg.key === P.EV.interlockPS) {
      // the seat module's own fore-aft byte, in hex as the captures show it
      const passenger = msg.key === P.EV.interlockPS;
      const v = passenger ? this.car.posPS : this.car.posDR;
      if (v !== null) {
        add(this.change(passenger ? 'posPS' : 'posDR', v, 'signal seat module position ' +
          (passenger ? 'passenger ' : 'driver ') + P.hexN(v, 2)));
      }
    }
    if (msg.key === P.EV.checkControl || msg.key === P.EV.cond) {
      // the backrests from the Check Control list; a switch-off forgets a fold
      [['foldDR', 'driver'], ['foldPS', 'passenger']].forEach((x) => {
        const v = this.car[x[0]];
        if (v !== null) add(this.change(x[0], v, 'signal backrest ' + x[1] + (v ? ' folded' : ' not folded')));
      });
    }
    return out;
  }
}

module.exports = { DecisionLog: DecisionLog, SignalTracker: SignalTracker, DEFAULT_MAX_BYTES: DEFAULT_MAX_BYTES };
