// SPDX-License-Identifier: GPL-3.0-or-later
// A small simulated car for easy exit's tests: it plays the car helper's side of the line protocol
// (lib/easy-exit/protocol.js) in virtual time, so the same car runs under the core tests (test/easy-exit/harness.js,
// times explicit) and behind the fake helper process (test/fake-car-helper.js, real time).
//
//   const car = new SimCar(opts)
//   car.input(line, t)      a request line from the backend at time t (ms)
//   car.quiet(keys, on)     stops / resumes sending these signals (['gear', ...]); their values still change
//   car.set(patch, t)       the car changes: { cond, gear, speedKmh, brake, beltDR, beltPS, beltRL, beltRR, occPS,
//                           doorDR, doorPS, remoteStart, seatDR, seatPS, seatFA, seatMem1, profile, foldDR, foldPS }
//                           (belts 0 unbuckled, 1
//                           buckled; occPS 3 occupied, 0 empty; doors 0 shut, 1 open; remoteStart true/false; seatDR /
//                           seatPS: an array of [byteIndex, value] pairs held in the driver's 0xb512 0x8017 /
//                           passenger's 0xb512 0x8015 payload, or [] / null released; seatFA / seatMem1 remain as
//                           aliases: true = byte 0 = 02 fore-aft / byte 9 = 01 memory 1 for the driver; profile: the
//                           active driver profile number 0x100b 0x8004, one byte, sent on subscribe when set, on
//                           change and again at wake (default null/undefined: no event); foldDR / foldPS: that front
//                           backrest folded (true / false), its Check Control ID 0117 / 0118 in 0xb51b 0x801c while the
//                           car is on (ready or driving: the car sends none while it is off, visit 8), the list sent on
//                           subscribe, at a fold or a condition change and at wake. A fold does not move the seat:
//                           the test drives it with driveTo())
//   car.sleep(t)            the head unit sleeps: nothing more is sent, signal events not yet delivered are lost
//                           (values still change with set())
//   car.wake(t)             it wakes: every subscribed signal is sent again, as the car's services come back
//                           (visit 4: the condition first, the gear 30 ms later, the doors, the park functions, the
//                           seat switch and the seat positions, the profile 240 ms after it, the Check Control list,
//                           the parking brake ~280 ms after it), and the repeats resume (opts.noWakeResend: ['remote']
//                           only if it changed during the sleep)
//   car.nextAt()            when it next has a line to send (Infinity: none)
//   car.take(t)             the lines due by t, in order: [{ t, line }]
//   car.seatAt(t[, seat])   a seat's hall counters at t: { SLV, SHV, LNV, SNV } (seat: 'driver' default | 'passenger')
//   car.motorsAt(t[, seat]) the axes whose motor runs at t
//   car.jobs                every motor job and STOP the module carried out: { t, seat, axis, dir } (dir 0 = STOP)
//   car.requests            every request line received: { t, line }
//   car.maxMotors           the most motors that ran at once
//
// Numbers from the workspace car-docs (vehicle-signals.md, seat-module.md): condition on change, gear every ~500 ms,
// speed every 20 ms while rolling then a final 0, never while standing. The seat module answers ~200 ms after a
// request (it acts on it halfway); the diagnostic gateway does NOT queue (car-tested at visit 6): a request that
// arrives while another is unanswered is dropped silently, not carried out and not answered (17 of 17 second
// requests got no answer; 3 of 3 sent after the first answer were answered). opts.gatewayQueue keeps the old
// queueing (one request waits for the previous answer) for a test that needs it. A motor starts ~100 ms after its
// job and stops by itself 3.0 s after the last one, coasts ~6 counts after a STOP; fore-aft 45.5 counts/s forward,
// 51.3 rearward. Belts every ~200 ms (CRC and alive counter as the car sends them), the doors every 5 s and on
// change, remote start ("remote start active" in the park functions) on change.
// opts.quiet: signals the car does not send by itself (a recording replayed beside it sends them): ['cond', ...].
// The seat switch and the seat's own fold move: the module drives an axis without a job from us, and a job or
// STOP for that axis does nothing until it ends (the switch overrides a diagnostic job). When the switch is
// released, a later motor job from us drives the seat again. `seatSwitch()` moves the seat without sending the car's
// own switch signals (driver 0xb512 0x8017, passenger 0xb512 0x8015), so position-based fallback tests keep
// exercising the fallback; set({ seatDR / seatPS }) sends both 15-byte signals on subscribe and on change (bytes
// 10-14 = 01; seatFA/seatMem1 are aliases for the driver's captured byte 0 = 02 / byte 9 = 01).
// The seat module's own positions (StatusSeatBackInterlock: driver 0xb512 0x800a, passenger 0x8007; byte 0 39 / 3a,
// byte 1 fore-aft, bytes 2-4 ff), as the car sends them (visit 2, visit 8): both on subscribe and at wake, then a seat's
// every interlockEveryMs while its fore-aft motor runs, whoever drives it (the module's own move, the switch or our
// job), and once more when it has stopped, each only when its byte 1 changed. Byte 1 is one step per 5 counts of SLV,
// 0 at 32788, measured on the driver's seat (visits 9 and 10: 3c at 33088, 3a at 33078, 23 at 32961, 22 at 32957); the
// passenger's is assumed the same. The car's goes from 0 to 99 or so; here it wraps (mod 256), so that a test may drive
// the seat further than the car's would go.
//   car.seatSwitch(axis, dir, t, ms[, seat])   the driver/passenger holds the switch: axis driven in dir for ms
//   car.driveTo(axis, to, t[, seat]) -> end    the module drives axis to `to` by itself (a fold and its return): the
//                                              time it gets there
'use strict';

const P = require('../../lib/easy-exit/protocol');

const DEFAULTS = {
  seat: { SLV: 33000, SHV: 32700, LNV: 32500, SNV: 32700 },
  ends: { SLV: [28000, 38000], SHV: [28000, 38000], LNV: [28000, 38000], SNV: [28000, 38000] },
  // counts/s, [plus, minus]
  rates: { SLV: [45.5, 51.3], SHV: [73.7, 90.0], LNV: [62.9, 69.2], SNV: [60, 66] },
  ackMs: 5,             // the helper's ok to a gateway call
  udsMs: 200,           // a UDS request's round trip (and the gateway busy time)
  stopMs: 0,            // > 0: a STOP's answer takes this long (a STOP can take 2.8 s under load)
  actMs: 100,           // when the module acts on a request, after it was sent
  stopsIgnored: 0,      // > 0: this many STOPs are answered but ignored (the motor runs on)
  startMs: 100,         // a motor starts this long after its job
  coastCounts: 6,       // after a STOP
  watchdogMs: 3000,     // the module stops a motor this long after its last job
  gearEveryMs: 500,
  speedEveryMs: 20,
  beltEveryMs: 200,
  doorEveryMs: 5000,
  interlockEveryMs: 1000,   // the seat module's own position events while a seat's fore-aft motor runs
  quiet: [],
  needsExtended: true,  // motor jobs refused (NRC 0x7F) outside the extended session (ASSUMED on the car)
  silentGateway: false, // the module never answers (a lost gateway)
  pendingEveryMs: 0,    // > 0: the module answers every request only with NRC 0x78 (response pending), again every
                        // this many ms, for pendingForMs: a module that never finishes
  pendingForMs: 120000,
  gatewayQueue: false,  // true: old queueing (a request waits for the earlier answer); default: drop while unanswered
  refuseSubs: [],       // services whose sub answers `error <id> subscription refused (0x07)`, e.g. ['0xb512']
  silentSubs: [],       // services whose sub is never answered and sends no values, e.g. ['0xb512']
  noWakeResend: [],     // signals the wake does not send again unless they changed during the sleep, e.g.
                        // ['remote']: the car re-sends 0xb538 0x8016 only on subscribe and on change (visit 8;
                        // a remote start that wakes the unit is a change, and is sent)
  car: { cond: 0x0a, gear: 3, speedKmh: 0, brake: 1, beltDR: 0, beltPS: 0, beltRL: 0, beltRR: 0, occPS: 0,
    doorDR: 0, doorPS: 0, remoteStart: false, seatFA: false, seatMem1: false, seatDR: null, seatPS: null,
    profile: null, foldDR: false, foldPS: false },
};

const SUB_KEYS = { '0x1531': ['cond'], '0x1536': ['gear'], '0xb519': ['speed', 'brake'], '0x3530': ['belt'],
  '0x5530': ['door'], '0xb538': ['remote'], '0xb512': ['seat', 'interlock'], '0xf8a6': [], '0x100b': ['profile'],
  '0xb51b': ['checkControl'] };
// the seat module's own position events: the key in this.next of each seat's repeats
const INTERLOCK_NEXT = { driver: 'interlockDR', passenger: 'interlockPS' };
// signals the car repeats: key -> the option with its period
const PERIODIC = { gear: 'gearEveryMs', belt: 'beltEveryMs', door: 'doorEveryMs' };

// The belts message's CRC (workspace car-docs/vehicle-signals.md; our own car-probes/speed-capture.js).
function crc3530(b) {
  let c = 0;
  for (let i = 1; i < b.length; i++) { c ^= b[i]; for (let k = 0; k < 8; k++) c = ((c << 1) & 255) ^ ((c & 128) ? 0x1d : 0); }
  return c ^ 0x21;
}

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
    const psBase = Object.assign({}, DEFAULTS.seat, o.passengerSeat);
    this.seats = {
      driver: { base: Object.assign({}, DEFAULTS.seat, o.seat), motor: {}, ext: false },
      passenger: { base: psBase, motor: {}, ext: false },
    };
    // when each repeats
    this.next = { gear: Infinity, belt: Infinity, door: Infinity, speed: Infinity, interlockDR: Infinity, interlockPS: Infinity };
    this.interlockSent = { driver: null, passenger: null };   // the byte 1 each seat's position event last carried
    this.resend = {};        // key -> when the wake sends it again (with its value then)
    this.alive = 0;
    this.jobs = [];
    this.requests = [];
    this.dropped = [];       // diagnostic requests dropped because an earlier one was unanswered: { t, hex }
    this.gatewayFree = 0;    // when the gateway's answer to the request in it goes out
    this.maxMotors = 0;
  }

  emit(t, line) { this.queue.push({ t: t, line: line, seq: this.seq++ }); this.queue.sort((a, b) => a.t - b.t || a.seq - b.seq); }
  ev(t, key, hex) { this.emit(t, 'ev ' + P.EV[key] + ' ' + hex); }

  speedHex() { return P.hexN(Math.min(0xfffe, Math.round(this.c.speedKmh * 64)), 4); }

  // A seat switch 15-byte payload: bytes 10-14 = 01, the held [byteIndex, value] pairs (see set()).
  seatHex(seat) {
    const b = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1];
    if (seat !== 'passenger') {
      if (this.c.seatFA) b[0] = 0x02;
      if (this.c.seatMem1) b[9] = 0x01;
    }
    const pairs = seat === 'passenger' ? this.c.seatPS : this.c.seatDR;
    if (Array.isArray(pairs)) pairs.forEach((p) => { b[p[0]] = p[1]; });
    return P.hexOf(b);
  }

  sendSignal(t, key) {
    if (!this.subs[key] || this.o.quiet.indexOf(key) >= 0 || this.asleep) return;
    // as the car sends it: the condition in byte 5 (byte 0 usually repeats it, but not always: decode byte 5)
    if (key === 'cond') this.ev(t, 'cond', P.hexN(this.c.cond, 2) + '00111202' + P.hexN(this.c.cond, 2) + '02');
    if (key === 'gear') this.ev(t, 'gear', P.hexN(this.c.gear, 2));
    if (key === 'speed') this.ev(t, 'speed', this.speedHex());
    if (key === 'brake') this.ev(t, 'brake', P.hexN(this.c.brake, 2));
    if (key === 'belt') {
      // byte 1: alive counter (bits 0-3); bytes 2-6: belt in bits 0-1, occupancy in bits 2-4, as the car's idle
      // bytes f0 e0 f0 f0 aa show; byte 0 the CRC. Byte 3 is the passenger (belt, occupancy), byte 5 the rear-right.
      this.alive = (this.alive + 1) % 15;
      const b = [0, 0xf0 | this.alive, 0xf0 | this.c.beltDR,
        0xe0 | ((this.c.occPS & 7) << 2) | (this.c.beltPS & 3),
        0xf0 | this.c.beltRL, 0xf0 | this.c.beltRR, 0xaa];
      b[0] = crc3530(b);
      this.ev(t, 'belt', P.hexOf(b));
    }
    if (key === 'door') {
      this.ev(t, 'door', '0108' + P.hexN(this.c.doorDR, 2) + P.hexN(this.c.doorPS, 2) + '00030300000000ffffffff00');
    }
    if (key === 'remote') this.ev(t, 'remote', '0101010' + (this.c.remoteStart ? '20002' : '10001') + '020f');
    if (key === 'seat') {
      // StatusSeatAdjustmentDR (0x8017) and statusSeatAdjustmentPS (0x8015): same 15-byte layout (workspace
      // car-docs/vehicle-signals.md, visit 8)
      this.ev(t, 'seat', this.seatHex('driver'));
      this.ev(t, 'seatPS', this.seatHex('passenger'));
    }
    if (key === 'profile' && this.c.profile !== null && this.c.profile !== undefined) {
      // active driver profile number: 0x100b 0x8004, one byte
      this.emit(t, 'ev 0x100b 0x8004 ' + P.hexN(this.c.profile, 2));
    }
    if (key === 'interlock') { this.sendInterlock(t, 'driver'); this.sendInterlock(t, 'passenger'); }
    if (key === 'checkControl') {
      // MenuCCMessage: bytes 0-1 0000, then three ID slots (fffe empty); the fold IDs only while the car is on
      const on = this.c.cond === 0x08 || this.c.cond === 0x0a;
      const ids = [];
      if (on && this.c.foldDR) ids.push('0117');
      if (on && this.c.foldPS) ids.push('0118');
      while (ids.length < 3) ids.push('fffe');
      this.ev(t, 'checkControl', '0000' + ids.join(''));
    }
  }

  // Byte 1 of a seat's own position event at t.
  interlockByte(t, seat) { return Math.round((this.posOf('SLV', t, seat) - 32788) / 5) & 255; }

  // One seat's own position event (StatusSeatBackInterlock) with its byte 1 at t.
  sendInterlock(t, seat) {
    const fa = this.interlockByte(t, seat);
    this.interlockSent[seat] = fa;
    this.ev(t, seat === 'passenger' ? 'interlockPS' : 'interlock', (seat === 'passenger' ? '3a' : '39') + P.hexN(fa, 2) + 'ffffff');
  }

  // Whether a seat's fore-aft motor runs at t, or is about to (its job acted on, the start delay not over).
  foreAftRunning(t, seat) {
    const m = this.seatState(seat).motor.SLV;
    return !!m && t < m.until;
  }

  // A seat's fore-aft motor started at t: its position events repeat from interlockEveryMs later.
  armInterlock(t, seat) {
    const k = INTERLOCK_NEXT[seat === 'passenger' ? 'passenger' : 'driver'];
    if (this.subs.interlock && !this.asleep && this.next[k] === Infinity) this.next[k] = t + this.o.interlockEveryMs;
  }

  // A seat's position repeat at t: sent if its byte 1 changed; again a period later while the motor runs.
  interlockTick(t, seat) {
    const k = INTERLOCK_NEXT[seat];
    const fa = this.interlockByte(t, seat);
    if (this.subs.interlock && this.o.quiet.indexOf('interlock') < 0 && !this.asleep && fa !== this.interlockSent[seat]) {
      this.sendInterlock(t, seat);
    }
    this.next[k] = this.foreAftRunning(t, seat) ? t + this.o.interlockEveryMs : Infinity;
  }

  // Stops (on) or resumes (off) sending these signals: ['gear', ...]. Their values still change with set().
  quiet(keys, on) {
    this.o.quiet = this.o.quiet.filter((k) => keys.indexOf(k) < 0).concat(on ? keys : []);
  }

  sleep() {
    this.asleep = true;
    this.resend = {};
    this.atSleep = Object.assign({}, this.c);   // noWakeResend: what changed while asleep
    // signal events not yet delivered are lost with it
    const gw = 'ev ' + P.EV.gateway + ' ';
    this.queue = this.queue.filter((q) => q.line.indexOf('ev ') !== 0 || q.line.indexOf(gw) === 0);
    Object.keys(this.next).forEach((k) => { this.next[k] = Infinity; });
  }

  wake(t) {
    this.asleep = false;
    const order = { cond: 0, gear: 30, door: 60, remote: 160, belt: 200, seat: 220, interlock: 220, profile: 240, checkControl: 250,
      brake: 280, speed: 280 };
    Object.keys(order).forEach((k) => {
      if (!this.subs[k]) return;
      if (k === 'remote' && this.o.noWakeResend.indexOf(k) >= 0 && this.atSleep &&
        this.atSleep.remoteStart === this.c.remoteStart) return;
      if (PERIODIC[k]) this.next[k] = t + order[k];
      else this.resend[k] = t + order[k];
    });
    if (this.subs.speed && this.c.speedKmh > 0) this.next.speed = t + order.speed + this.o.speedEveryMs;
    ['driver', 'passenger'].forEach((seat) => { if (this.foreAftRunning(t, seat)) this.armInterlock(t + order.interlock, seat); });
  }

  repeat(t, key) {
    this.next[key] = this.subs[key] ? t + this.o[PERIODIC[key]] : Infinity;
  }

  set(patch, t) {
    const was = Object.assign({}, this.c);
    Object.assign(this.c, patch);
    const changed = (k) => patch[k] !== undefined && patch[k] !== was[k];
    if (changed('cond')) this.sendSignal(t, 'cond');
    if (changed('gear')) { this.sendSignal(t, 'gear'); this.repeat(t, 'gear'); }
    if (changed('brake')) this.sendSignal(t, 'brake');
    if (changed('beltDR') || changed('beltPS') || changed('beltRL') || changed('beltRR') || changed('occPS')) {
      this.sendSignal(t, 'belt'); this.repeat(t, 'belt');
    }
    if (changed('doorDR') || changed('doorPS')) { this.sendSignal(t, 'door'); this.repeat(t, 'door'); }
    if (changed('remoteStart')) this.sendSignal(t, 'remote');
    if (changed('seatFA') || changed('seatMem1') || changed('seatDR') || changed('seatPS')) this.sendSignal(t, 'seat');
    if (changed('profile')) this.sendSignal(t, 'profile');
    if (changed('foldDR') || changed('foldPS') || changed('cond')) this.sendSignal(t, 'checkControl');
    if (changed('speedKmh')) {
      this.sendSignal(t, 'speed');                 // the first value at once; the final 0 too
      this.next.speed = this.c.speedKmh > 0 && this.subs.speed ? t + this.o.speedEveryMs : Infinity;
    }
  }

  nextAt() {
    const n = this.next;
    const r = this.resend;
    return Math.min(this.queue.length ? this.queue[0].t : Infinity, n.gear, n.belt, n.door, n.speed, n.interlockDR,
      n.interlockPS, Math.min.apply(null, Object.keys(r).map((k) => r[k])));
  }

  take(t) {
    Object.keys(this.resend).filter((k) => this.resend[k] <= t).sort((a, b) => this.resend[a] - this.resend[b])
      .forEach((k) => { this.sendSignal(this.resend[k], k); delete this.resend[k]; });
    for (;;) {
      const keys = Object.keys(this.next).filter((k) => this.next[k] <= t);
      if (!keys.length) break;
      const k = keys.reduce((a, b) => (this.next[b] < this.next[a] ? b : a));
      if (k === INTERLOCK_NEXT.driver || k === INTERLOCK_NEXT.passenger) {
        this.interlockTick(this.next[k], k === INTERLOCK_NEXT.driver ? 'driver' : 'passenger');
        continue;
      }
      this.sendSignal(this.next[k], k);
      this.next[k] += k === 'speed' ? this.o.speedEveryMs : this.o[PERIODIC[k]];
    }
    const out = [];
    while (this.queue.length && this.queue[0].t <= t) out.push(this.queue.shift());
    return out.map((q) => ({ t: q.t, line: q.line }));
  }

  // --- the seat modules ------------------------------------------------------------------------------------------

  seatState(seat) { return this.seats[seat === 'passenger' ? 'passenger' : 'driver']; }
  rate(axis, dir) { return this.o.rates[axis][dir === P.PLUS ? 0 : 1]; }

  posOf(axis, t, seat) {
    const st = this.seatState(seat);
    const m = st.motor[axis];
    let v = st.base[axis];
    if (m && t > m.from) {
      const end = Math.min(t, m.until);
      const d = (end - m.from) / 1000 * this.rate(axis, m.dir);
      v += m.dir === P.PLUS ? d : -d;
    }
    const e = this.o.ends[axis];
    return Math.max(e[0], Math.min(e[1], v));
  }

  seatAt(t, seat) {
    const st = this.seatState(seat);
    const s = {};
    Object.keys(st.base).forEach((a) => { s[a] = Math.round(this.posOf(a, t, seat)); });
    return s;
  }

  motorsAt(t, seat) {
    const names = seat ? [seat === 'passenger' ? 'passenger' : 'driver'] : ['driver', 'passenger'];
    const found = [];
    names.forEach((n) => {
      Object.keys(this.seats[n].motor).forEach((a) => {
        const m = this.seats[n].motor[a];
        if (m && t >= m.from && t < m.until && found.indexOf(a) < 0) found.push(a);
      });
    });
    return found;
  }

  // Folds a motor that has stopped by t into the base position.
  settle(axis, t, seat) {
    const st = this.seatState(seat);
    const m = st.motor[axis];
    if (m && m.until <= t) { st.base[axis] = this.posOf(axis, t, seat); st.motor[axis] = null; }
  }

  // The seat switch held (or the module's own move): axis driven in dir from t for ms, whatever we send.
  seatSwitch(axis, dir, t, ms, seat) {
    const st = this.seatState(seat);
    this.settle(axis, t, seat);
    st.base[axis] = this.posOf(axis, t, seat);
    st.motor[axis] = { dir: dir, from: t, until: t + ms, manual: true };
    this.manualMoves = (this.manualMoves || 0) + 1;
    this.countMotors();
    if (axis === 'SLV') this.armInterlock(t, seat);
  }

  driveTo(axis, to, t, seat) {
    const st = this.seatState(seat);
    this.settle(axis, t, seat);
    const at = this.posOf(axis, t, seat);
    const dir = to > at ? P.PLUS : P.MINUS;
    const ms = Math.abs(to - at) / this.rate(axis, dir) * 1000;
    this.seatSwitch(axis, dir, t, ms, seat);
    return t + ms;
  }

  // The module acts on a motor job (dir 1/2) or a STOP (dir 0) at t.
  act(seat, axis, dir, t) {
    const st = this.seatState(seat);
    this.settle(axis, t, seat);
    const m = st.motor[axis];
    if (dir === 0 && this.o.stopsIgnored > 0) { this.o.stopsIgnored--; return; }
    this.jobs.push({ t: t, seat: seat, axis: axis, dir: dir });
    if (m && m.manual && t < m.until) return;   // the switch overrides

    if (dir === 0) {
      if (!m) return;
      // runs on for the coast, then stops (a motor that hasn't started yet doesn't)
      const coastMs = m.from > t ? 0 : this.o.coastCounts / this.rate(axis, m.dir) * 1000;
      m.until = Math.min(m.until, Math.max(t, m.from) + coastMs);
      return;
    }
    if (m && m.dir === dir) { m.until = t + this.o.watchdogMs; return; }   // the job resent: the watchdog re-armed
    if (m) { st.base[axis] = this.posOf(axis, t, seat); }
    st.motor[axis] = { dir: dir, from: t + this.o.startMs, until: t + this.o.watchdogMs };
    st.base[axis] = this.posOf(axis, t, seat);
    this.countMotors();
    if (axis === 'SLV') this.armInterlock(t, seat);
  }

  // The most motors running at once so far (each motor's run is [from, until)).
  countMotors() {
    const runs = [];
    ['driver', 'passenger'].forEach((n) => {
      Object.keys(this.seats[n].motor).forEach((a) => {
        const m = this.seats[n].motor[a];
        if (m) runs.push(m);
      });
    });
    runs.forEach((r) => {
      const n = runs.filter((o) => o.from <= r.from && r.from < o.until).length;
      if (r.from < r.until) this.maxMotors = Math.max(this.maxMotors, n);
    });
  }

  input(line, t) {
    this.requests.push({ t: t, line: line });
    const w = String(line).trim().split(/\s+/);
    const id = w[1];
    if (w[0] === 'sub') {
      const svc = String(w[2]).toLowerCase();
      const listed = (list) => (list || []).some((x) => String(x).toLowerCase() === svc);
      if (listed(this.o.refuseSubs)) { this.emit(t + 1, 'error ' + id + ' subscription refused (0x07)'); return; }
      if (listed(this.o.silentSubs)) return;
      const keys = SUB_KEYS[svc] || SUB_KEYS[w[2]] || [];
      this.emit(t + 1, 'ok ' + id);
      keys.forEach((k) => {
        this.subs[k] = true;
        this.sendSignal(t + 2, k);
        if (PERIODIC[k] && this.next[k] === Infinity) this.repeat(t + 2, k);
      });
      if (this.subs.speed && this.c.speedKmh > 0) this.next.speed = t + 2 + this.o.speedEveryMs;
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
    const seat = unit === P.DRIVER_SEAT ? 'driver' : unit === P.PASSENGER_SEAT ? 'passenger' : null;
    if (!seat) return;   // no other unit answers here
    const st = this.seats[seat];
    if (this.o.pendingEveryMs > 0) {
      const b = [0xf0, 0xf2, 0x71, 1, 0x0f, 0x0b, unit, 0, 3, 0x7f, sid, 0x78];
      for (let at = t + this.o.udsMs; at < t + this.o.pendingForMs; at += this.o.pendingEveryMs) {
        this.ev(at, 'gateway', P.hexN(b.length, 8) + P.hexOf(b) + '000c00000000');
      }
      return;
    }
    const isStop = sid === 0x2e && data[0] === 0xd7 && data[1] === 0x08 && data[3] === 0 && P.AXES[data[2]];
    const answerMs = isStop && this.o.stopMs > 0 ? this.o.stopMs : this.o.udsMs;
    if (!this.o.gatewayQueue && t < this.gatewayFree) {
      // the gateway does not queue: the request is dropped (not carried out, no answer)
      this.dropped.push({ t: t, hex: h });
      return;
    }
    const start = this.o.gatewayQueue ? Math.max(t, this.gatewayFree) : t;
    this.gatewayFree = start + answerMs;
    const at = start + this.o.actMs;
    const reply = (uds) => {
      const b = [0xf0, 0xf2, 0x71, 1, 0x0f, 0x0b, unit, 0, uds.length].concat(uds);
      this.ev(start + answerMs, 'gateway', P.hexN(b.length, 8) + P.hexOf(b) + '000c00000000');
    };
    if (sid === 0x10) {
      st.ext = data[0] === 0x03;
      reply([0x50, data[0], 0, 0x32, 1, 0xf4]);
      return;
    }
    if (sid === 0x22 && data[0] === 0xd7 && data[1] === 0x02) {
      Object.keys(st.motor).forEach((a) => this.settle(a, at, seat));
      const pos = this.seatAt(at, seat);
      const u = [0x62, 0xd7, 0x02];
      P.AXES.forEach((a) => { u.push(pos[a] >> 8, pos[a] & 255); });
      for (let i = P.AXES.length; i < 11; i++) u.push(0x80, 0);
      reply(u);
      return;
    }
    if (sid === 0x2e && data[0] === 0xd7 && data[1] === 0x08) {
      const axis = P.AXES[data[2]];
      if (!axis) { reply([0x7f, 0x2e, 0x31]); return; }
      if (data[3] !== 0 && this.o.needsExtended && !st.ext) { reply([0x7f, 0x2e, 0x7f]); return; }
      this.act(seat, axis, data[3], at);
      reply([0x6e, 0xd7, 0x08]);
      return;
    }
    reply([0x7f, sid, 0x11]);
  }
}

module.exports = { SimCar: SimCar, DEFAULTS: DEFAULTS, crc3530: crc3530 };
