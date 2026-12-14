// SPDX-License-Identifier: GPL-3.0-or-later
// A small simulated car for easy exit's tests: it plays the car helper's side of the line protocol
// (lib/easy-exit/protocol.js) in virtual time, so the same car runs under the core tests (test/easy-exit/harness.js,
// times explicit) and behind the fake helper process (test/fake-car-helper.js, real time).
//
//   const car = new SimCar(opts)
//   car.input(line, t)      a request line from the backend at time t (ms)
//   car.set(patch, t)       the car changes: { cond, gear, speedKmh, brake }
//   car.nextAt()            when it next has a line to send (Infinity: none)
//   car.take(t)             the lines due by t, in order: [{ t, line }]
//   car.seatAt(t)           the seat's hall counters at t: { SLV, SHV, LNV, SNV }
//   car.motorsAt(t)         the axes whose motor runs at t
//   car.jobs                every motor job and STOP the module carried out: { t, axis, dir } (dir 0 = STOP)
//   car.requests            every request line received: { t, line }
//
// Numbers from the workspace car-docs (vehicle-signals.md, seat-module.md): condition on change, gear every ~500 ms,
// speed every 20 ms while rolling then a final 0, never while standing. The seat module answers ~200 ms after a
// request (it acts on it halfway), a motor starts ~100 ms after its job and stops by itself 3.0 s after the last
// one, coasts ~6 counts after a STOP; fore-aft 45.5 counts/s forward, 51.3 rearward.
// Not modelled yet: belts, doors, remote start (tickets 03, 07), the seat switch (06).
'use strict';

const P = require('../../lib/easy-exit/protocol');

const DEFAULTS = {
  seat: { SLV: 33000, SHV: 32700, LNV: 32500, SNV: 32700 },
  ends: { SLV: [28000, 38000], SHV: [28000, 38000], LNV: [28000, 38000], SNV: [28000, 38000] },
  // counts/s, [plus, minus]
  rates: { SLV: [45.5, 51.3], SHV: [73.7, 90.0], LNV: [62.9, 69.2], SNV: [60, 66] },
  ackMs: 5,             // the helper's ok to a gateway call
  udsMs: 200,           // a UDS request's round trip
  actMs: 100,           // when the module acts on a request, after it was sent
  startMs: 100,         // a motor starts this long after its job
  coastCounts: 6,       // after a STOP
  watchdogMs: 3000,     // the module stops a motor this long after its last job
  gearEveryMs: 500,
  speedEveryMs: 20,
  needsExtended: true,  // motor jobs refused (NRC 0x7F) outside the extended session (ASSUMED on the car)
  silentGateway: false, // the module never answers (a lost gateway)
  car: { cond: 0x0a, gear: 3, speedKmh: 0, brake: 1 },
};

const SUB_KEYS = { '0x1531': ['cond'], '0x1536': ['gear'], '0xb519': ['speed', 'brake'], '0xf8a6': [] };

class SimCar {
  constructor(opts) {
    const o = opts || {};
    this.o = Object.assign({}, DEFAULTS, o);
    this.o.rates = Object.assign({}, DEFAULTS.rates, o.rates);
    this.o.ends = Object.assign({}, DEFAULTS.ends, o.ends);
    this.c = Object.assign({}, DEFAULTS.car, o.car);
    this.subs = {};          // 'cond' | 'gear' | 'speed' | 'brake' -> true
    this.queue = [];         // { t, line, seq }
    this.seq = 0;
    this.base = Object.assign({}, DEFAULTS.seat, o.seat);
    this.baseT = {};         // axis -> time base is valid at
    this.motor = {};         // axis -> { dir, from (moving since), until (stops at, by itself) }
    this.ext = false;
    this.nextGear = Infinity;
    this.nextSpeed = Infinity;
    this.jobs = [];
    this.requests = [];
  }

  emit(t, line) { this.queue.push({ t: t, line: line, seq: this.seq++ }); this.queue.sort((a, b) => a.t - b.t || a.seq - b.seq); }
  ev(t, key, hex) { this.emit(t, 'ev ' + P.EV[key] + ' ' + hex); }

  speedHex() { return P.hexN(Math.min(0xfffe, Math.round(this.c.speedKmh * 64)), 4); }

  sendSignal(t, key) {
    if (!this.subs[key]) return;
    // as the car sends it: the condition in byte 5 (byte 0 usually repeats it, but not always: decode byte 5)
    if (key === 'cond') this.ev(t, 'cond', P.hexN(this.c.cond, 2) + '00111202' + P.hexN(this.c.cond, 2) + '02');
    if (key === 'gear') this.ev(t, 'gear', P.hexN(this.c.gear, 2));
    if (key === 'speed') this.ev(t, 'speed', this.speedHex());
    if (key === 'brake') this.ev(t, 'brake', P.hexN(this.c.brake, 2));
  }

  set(patch, t) {
    const was = Object.assign({}, this.c);
    Object.assign(this.c, patch);
    if (patch.cond !== undefined && patch.cond !== was.cond) this.sendSignal(t, 'cond');
    if (patch.gear !== undefined && patch.gear !== was.gear) { this.sendSignal(t, 'gear'); if (this.subs.gear) this.nextGear = t + this.o.gearEveryMs; }
    if (patch.brake !== undefined && patch.brake !== was.brake) this.sendSignal(t, 'brake');
    if (patch.speedKmh !== undefined && patch.speedKmh !== was.speedKmh) {
      this.sendSignal(t, 'speed');                 // the first value at once; the final 0 too
      this.nextSpeed = this.c.speedKmh > 0 && this.subs.speed ? t + this.o.speedEveryMs : Infinity;
    }
  }

  nextAt() {
    return Math.min(this.queue.length ? this.queue[0].t : Infinity, this.nextGear, this.nextSpeed);
  }

  take(t) {
    while (this.nextGear <= t || this.nextSpeed <= t) {
      if (this.nextGear <= this.nextSpeed) { this.sendSignal(this.nextGear, 'gear'); this.nextGear += this.o.gearEveryMs; }
      else { this.sendSignal(this.nextSpeed, 'speed'); this.nextSpeed += this.o.speedEveryMs; }
    }
    const out = [];
    while (this.queue.length && this.queue[0].t <= t) out.push(this.queue.shift());
    return out.map((q) => ({ t: q.t, line: q.line }));
  }

  // --- the seat module -------------------------------------------------------------------------------------------

  rate(axis, dir) { return this.o.rates[axis][dir === P.PLUS ? 0 : 1]; }

  posOf(axis, t) {
    const m = this.motor[axis];
    let v = this.base[axis];
    if (m && t > m.from) {
      const end = Math.min(t, m.until);
      const d = (end - m.from) / 1000 * this.rate(axis, m.dir);
      v += m.dir === P.PLUS ? d : -d;
    }
    const e = this.o.ends[axis];
    return Math.max(e[0], Math.min(e[1], v));
  }

  seatAt(t) {
    const s = {};
    Object.keys(this.base).forEach((a) => { s[a] = Math.round(this.posOf(a, t)); });
    return s;
  }

  motorsAt(t) { return Object.keys(this.motor).filter((a) => { const m = this.motor[a]; return m && t >= m.from && t < m.until; }); }

  // Folds a motor that has stopped by t into the base position.
  settle(axis, t) {
    const m = this.motor[axis];
    if (m && m.until <= t) { this.base[axis] = this.posOf(axis, t); this.motor[axis] = null; }
  }

  // The module acts on a motor job (dir 1/2) or a STOP (dir 0) at t.
  act(axis, dir, t) {
    this.settle(axis, t);
    const m = this.motor[axis];
    this.jobs.push({ t: t, axis: axis, dir: dir });
    if (dir === 0) {
      if (!m) return;
      // runs on for the coast, then stops (a motor that hasn't started yet doesn't)
      const coastMs = m.from > t ? 0 : this.o.coastCounts / this.rate(axis, m.dir) * 1000;
      m.until = Math.min(m.until, Math.max(t, m.from) + coastMs);
      return;
    }
    if (m && m.dir === dir) { m.until = t + this.o.watchdogMs; return; }   // the job resent: the watchdog re-armed
    if (m) { this.base[axis] = this.posOf(axis, t); }
    this.motor[axis] = { dir: dir, from: t + this.o.startMs, until: t + this.o.watchdogMs };
    this.base[axis] = this.posOf(axis, t);
  }

  input(line, t) {
    this.requests.push({ t: t, line: line });
    const w = String(line).trim().split(/\s+/);
    const id = w[1];
    if (w[0] === 'sub') {
      const keys = SUB_KEYS[w[2]] || [];
      this.emit(t + 1, 'ok ' + id);
      keys.forEach((k) => { this.subs[k] = true; this.sendSignal(t + 2, k); });
      if (this.subs.gear && this.nextGear === Infinity) this.nextGear = t + 2 + this.o.gearEveryMs;
      if (this.subs.speed && this.c.speedKmh > 0) this.nextSpeed = t + 2 + this.o.speedEveryMs;
      return;
    }
    if (w[0] !== 'call') { this.emit(t + 1, 'error ' + id + ' unknown request'); return; }
    if (w.slice(2, 6).join(' ') !== P.GATEWAY_CALL) { this.emit(t + 1, 'error ' + id + ' unknown request (sim)'); return; }
    this.emit(t + this.o.ackMs, 'ok ' + id + ' 00000001');
    if (this.o.silentGateway) return;
    this.gateway(w[6], t);
  }

  gateway(h, t) {
    const unit = parseInt(h.slice(2, 4), 16);
    const sid = parseInt(h.slice(4, 6), 16);
    const n = parseInt(h.slice(8, 12), 16);
    const data = P.bytes(h.slice(20, 20 + 2 * n));
    if (unit !== P.DRIVER_SEAT) return;   // no other unit answers here
    const at = t + this.o.actMs;
    const reply = (uds) => {
      const b = [0xf0, 0xf2, 0x71, 1, 0x0f, 0x0b, unit, 0, uds.length].concat(uds);
      this.ev(t + this.o.udsMs, 'gateway', P.hexN(b.length, 8) + P.hexOf(b) + '000c00000000');
    };
    if (sid === 0x10) {
      this.ext = data[0] === 0x03;
      reply([0x50, data[0], 0, 0x32, 1, 0xf4]);
      return;
    }
    if (sid === 0x22 && data[0] === 0xd7 && data[1] === 0x02) {
      Object.keys(this.motor).forEach((a) => this.settle(a, at));
      const pos = this.seatAt(at);
      const u = [0x62, 0xd7, 0x02];
      P.AXES.forEach((a) => { u.push(pos[a] >> 8, pos[a] & 255); });
      for (let i = P.AXES.length; i < 11; i++) u.push(0x80, 0);
      reply(u);
      return;
    }
    if (sid === 0x2e && data[0] === 0xd7 && data[1] === 0x08) {
      const axis = P.AXES[data[2]];
      if (!axis) { reply([0x7f, 0x2e, 0x31]); return; }
      if (data[3] !== 0 && this.o.needsExtended && !this.ext) { reply([0x7f, 0x2e, 0x7f]); return; }
      this.act(axis, data[3], at);
      reply([0x6e, 0xd7, 0x08]);
      return;
    }
    reply([0x7f, sid, 0x11]);
  }
}

module.exports = { SimCar: SimCar, DEFAULTS: DEFAULTS };
