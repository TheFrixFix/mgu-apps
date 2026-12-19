// SPDX-License-Identifier: GPL-3.0-or-later
// Runs easy exit's pure core (lib/easy-exit/core.js) against the simulated car (sim-car.js) in virtual time: every
// line the core sends reaches the car at once, every line the car sends reaches the core at its time, and the core
// gets a tick when it asked for one (out.wakeAt). Times are explicit: the monotonic ms of the run, and the wall
// clock as wall0 + that + wallShift (a head-unit sleep: the monotonic clock pauses, the wall clock jumps; add the
// sleep's length to h.wallShift at the moment it ends).
//
//   const h = new Harness({ car: { ... sim-car opts }, settings: { enabled: true } })
//   h.at(t, fn)        runs fn(h) at time t (car changes: h.car.set(patch, h.t))
//   h.replay(events)   car lines at their times, beside the simulated car: [{ t, line }] (loadRecording)
//   h.sleep(t, ms, wakeAfter)  the head unit sleeps at t for ms of wall time: the car goes silent, the wall clock
//                      jumps by ms (the monotonic one pauses), and wakeAfter ms later (default 1000) the car wakes
//                      and sends its current values again (sim-car wake). The core sees a sleep only when the
//                      wall clock jumps by MORE than WAKE_JUMP_MS (1000, core.js) against the monotonic one: a jump
//                      of exactly 1000 ms is no sleep and gets no correction; use 1500 ms or more
//   h.run(t)           runs until time t, and that includes what is scheduled AT t: to check the state before an
//                      event at t, run to t - 1. A move's first motor job isn't in h.car.jobs right after its
//                      trigger: the core asks for the extended session, reads the position, then sends the job,
//                      each a UDS round trip (sim-car udsMs, 200), so the job lands ~500 ms later. Run on past
//                      it, or schedule what depends on the job at a fixed later time
//   h.settings(s)      a settings change now
//   h.master(on)       the master switch now (the settings as they were)
//   h.comfort(on)      Comfort's easy exit setting now (D9)
//   h.statuses         the distinct statuses the core reported, in order: 'ready', 'exiting', ...
//   h.persists         every state the core asked to persist: { t, value }
//   h.sent             every line the core sent: { t, line }
//   h.logs             the core's log lines
//   h.observe(fn)      fn(h, input, before, r) after every core step: before is the core state passed in, r what
//                      step returned (r.state, r.out); random-test.js checks its invariants this way
//   loadRecording(file) -> { wall0, events: [{ t, line }] }   a car capture (speed-capture / climate-capture TSV,
//                      workspace notes/recordings.md): its ev lines as helper lines at their ms
'use strict';

const fs = require('fs');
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
    this.pstatuses = [];
    this.pstatus = null;
    this.persists = [];
    this.sent = [];
    this.logs = [];
    this.script = [];
    this.wakeAt = null;
    this.wallShift = 0;
    this.observers = [];
    this.state = core.init(o.core);
    this.section = Object.assign({ enabled: true }, o.settings);
    this.input({ kind: 'settings', settings: this.section, master: o.master !== false });
    this.input({ kind: 'helper', up: true });
  }

  input(inp) {
    inp.mono = this.t;
    inp.wall = this.wall0 + this.t + this.wallShift;
    const before = this.state;
    const r = core.step(before, inp);
    this.state = r.state;
    const out = r.out;
    out.log.forEach((l) => this.logs.push(this.t + ' ' + l));
    if (out.persist !== undefined) this.persists.push({ t: this.t, value: out.persist });
    const st = out.status.status + (out.status.detail ? ': ' + out.status.detail : '');
    if (st !== this.status) { this.status = st; this.statuses.push(out.status.status); }
    if (out.passengerStatus) {
      const ps = out.passengerStatus.status + (out.passengerStatus.detail ? ': ' + out.passengerStatus.detail : '');
      if (ps !== this.pstatus) { this.pstatus = ps; this.pstatuses.push(out.passengerStatus.status); }
    }
    this.wakeAt = out.wakeAt;
    out.helper.forEach((line) => { this.sent.push({ t: this.t, line: line }); this.car.input(line, this.t); });
    this.observers.forEach((fn) => fn(this, inp, before, r));
    return r;
  }

  observe(fn) { this.observers.push(fn); }

  settings(s, master) {
    this.section = Object.assign({ enabled: true }, s);
    this.input({ kind: 'settings', settings: this.section, master: master !== false });
  }

  // The master switch alone: the feature's settings as they were.
  master(on) { this.input({ kind: 'settings', settings: this.section, master: on }); }

  // Comfort's easy exit switched on or off (the backend reads it from Comfort's data file).
  comfort(on) { this.input({ kind: 'comfort', on: on }); }

  at(t, fn) { this.script.push({ t: t, fn: fn }); this.script.sort((a, b) => a.t - b.t); }

  replay(events) {
    events.forEach((e) => this.script.push({ t: e.t, fn: (h) => h.input({ kind: 'line', line: e.line }) }));
    this.script.sort((a, b) => a.t - b.t);   // stable: lines at the same ms keep their order
  }

  sleep(t, ms, wakeAfter) {
    const w = wakeAfter === undefined ? 1000 : wakeAfter;
    this.at(t, (h) => { h.car.sleep(h.t); h.wallShift += ms; });
    this.at(t + w, (h) => h.car.wake(h.t));
  }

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

  seat(seat) { return this.car.seatAt(this.t, seat); }
}

function loadRecording(file) {
  const text = fs.readFileSync(file, 'utf8');
  const start = /start (\S+Z)/.exec(text);
  const events = [];
  text.split('\n').forEach((line) => {
    const c = line.split('\t');
    if (line[0] === '#' || c[1] !== 'ev' || !/^\d+$/.test(c[0])) return;
    events.push({ t: +c[0], line: 'ev ' + c[2] + ' ' + c[3] });
  });
  return { wall0: start ? Date.parse(start[1]) : WALL0, events: events };
}

module.exports = { Harness: Harness, WALL0: WALL0, loadRecording: loadRecording };
