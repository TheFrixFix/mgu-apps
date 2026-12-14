// SPDX-License-Identifier: GPL-3.0-or-later
// Runs easy exit's pure core (lib/easy-exit/core.js) against the simulated car (sim-car.js) in virtual time: every
// line the core sends reaches the car at once, every line the car sends reaches the core at its time, and the core
// gets a tick when it asked for one (out.wakeAt). Times are explicit: the monotonic ms of the run, and the wall
// clock as wall0 + that (a sleep can be added later by shifting wall).
//
//   const h = new Harness({ car: { ... sim-car opts }, settings: { enabled: true } })
//   h.at(t, fn)        runs fn(h) at time t (car changes: h.car.set(patch, h.t))
//   h.run(t)           runs until time t
//   h.settings(s)      a settings change now
//   h.statuses         the distinct statuses the core reported, in order: 'ready', 'exiting', ...
//   h.persists         every state the core asked to persist: { t, value }
//   h.sent             every line the core sent: { t, line }
//   h.logs             the core's log lines
'use strict';

const core = require('../../lib/easy-exit/core');
const SimCar = require('./sim-car').SimCar;

const WALL0 = Date.parse('2026-01-01T12:00:00.000Z');

class Harness {
  constructor(opts) {
    const o = opts || {};
    this.car = new SimCar(o.car);
    this.t = 0;
    this.wall0 = o.wall0 || WALL0;
    this.statuses = [];
    this.status = null;
    this.persists = [];
    this.sent = [];
    this.logs = [];
    this.script = [];
    this.wakeAt = null;
    this.state = core.init(o.core);
    this.input({ kind: 'settings', settings: Object.assign({ enabled: true }, o.settings), master: o.master !== false });
    this.input({ kind: 'helper', up: true });
  }

  input(inp) {
    inp.mono = this.t;
    inp.wall = this.wall0 + this.t;
    const r = core.step(this.state, inp);
    this.state = r.state;
    const out = r.out;
    out.log.forEach((l) => this.logs.push(this.t + ' ' + l));
    if (out.persist !== undefined) this.persists.push({ t: this.t, value: out.persist });
    const st = out.status.status + (out.status.detail ? ': ' + out.status.detail : '');
    if (st !== this.status) { this.status = st; this.statuses.push(out.status.status); }
    this.wakeAt = out.wakeAt;
    out.helper.forEach((line) => { this.sent.push({ t: this.t, line: line }); this.car.input(line, this.t); });
    return r;
  }

  settings(s, master) { this.input({ kind: 'settings', settings: Object.assign({ enabled: true }, s), master: master !== false }); }

  at(t, fn) { this.script.push({ t: t, fn: fn }); this.script.sort((a, b) => a.t - b.t); }

  run(until) {
    for (let guard = 0; guard < 1e6; guard++) {
      const next = Math.min(this.car.nextAt(), this.wakeAt === null ? Infinity : this.wakeAt,
        this.script.length ? this.script[0].t : Infinity);
      if (next > until) { this.t = until; return this; }
      this.t = Math.max(this.t, next);
      if (this.script.length && this.script[0].t <= this.t) { this.script.shift().fn(this); continue; }
      const lines = this.car.take(this.t);
      if (lines.length) { lines.forEach((l) => this.input({ kind: 'line', line: l.line })); continue; }
      if (this.wakeAt !== null && this.wakeAt <= this.t) this.input({ kind: 'tick' });
    }
    throw new Error('harness: no progress at t=' + this.t);
  }

  seat() { return this.car.seatAt(this.t); }
}

module.exports = { Harness: Harness, WALL0: WALL0 };
