#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit's core seam: the pure core (lib/easy-exit/core.js) driven with helper lines and explicit times against a
// simulated car and seat (harness.js, sim-car.js). Asserts only what a driver would notice: whether, where and when
// the seat moves, what is persisted, what the app is told. Plain node, no dependencies; Node 8.16.2 too.
//
//   node test/easy-exit/core-test.js [name-substring]
'use strict';

const assert = require('assert');
const path = require('path');
const Harness = require('./harness').Harness;
const loadRecording = require('./harness').loadRecording;
const crc3530 = require('./sim-car').crc3530;
const Proto = require('../../lib/easy-exit/protocol');   // the helper's line protocol: the seam's wire format
const signals = require('../../lib/easy-exit/signals');   // the car's events decoded

const READY = 0x08;
const DRIVING = 0x0a;
const ENDING = 0x0c;
const RESIDING = 0x05;
const P = 3;
const D = 5;
const TOLERANCE = 10;   // counts: where a move may land around its target

const tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }

// The car is driving (the engine on), stands in P, then is switched off as the car does it: ending, then residing.
function switchOffAt(h, t) {
  h.at(t, () => h.car.set({ cond: ENDING }, h.t));
  h.at(t + 240, () => h.car.set({ cond: RESIDING }, h.t));
}

// The backend has seen P before (its saved state says automatic), so only the exit and the return write the state.
const AUTOMATIC = { saved: { automatic: true } };

function standingInP(opts) {
  return new Harness(Object.assign({ core: AUTOMATIC, car: { car: { cond: DRIVING, gear: P, speedKmh: 0 } } }, opts));
}

// A recording's events with the driver's belt as value in the belts messages that which(event) picks.
function withDriverBelt(events, value, which) {
  const belt = 'ev ' + Proto.EV.belt + ' ';
  return events.map((e) => {
    if (e.line.indexOf(belt) !== 0 || !which(e)) return e;
    const b = Proto.bytes(e.line.slice(belt.length));
    b[2] = 0xf0 | value;
    b[0] = crc3530(b);
    return { t: e.t, line: belt + Proto.hexOf(b) };
  });
}

// Every motor job the module carried out after the first is answered by a STOP or the module's own end.
function assertMotorsStopped(h) {
  assert.deepStrictEqual(h.car.motorsAt(h.t + 3500), [], 'no motor runs (or would run on) after the move');
  const last = h.car.jobs[h.car.jobs.length - 1];
  if (last) assert.strictEqual(last.dir, 0, 'the last thing the module was told is a STOP');
}

test('switch-off in P: the seat moves back by the default, Automatic Medium (200 counts fore-aft), the app sees exiting then out, the state is persisted', () => {
  const h = standingInP();
  h.run(1000);
  assert.deepStrictEqual(h.statuses, ['starting', 'ready']);
  const before = h.seat();
  switchOffAt(h, 2000);
  h.run(10000);
  const after = h.seat();
  assert.ok(Math.abs(after.SLV - (before.SLV - 200)) <= TOLERANCE, 'fore-aft ' + before.SLV + ' -> ' + after.SLV);
  assert.deepStrictEqual([after.SHV, after.LNV, after.SNV], [before.SHV, before.LNV, before.SNV], 'only fore-aft moves');
  assert.deepStrictEqual(h.statuses, ['starting', 'ready', 'exiting', 'out']);
  const started = h.car.jobs[0].t;
  assert.ok(started - 2000 < 800, 'the move starts at once (' + (started - 2000) + ' ms after the switch-off)');
  assertMotorsStopped(h);
  assert.strictEqual(h.persists.length, 1, 'persisted once, when the exit finished');
  assert.deepStrictEqual(Object.keys(h.persists[0].value.sitting), ['SLV']);
  assert.strictEqual(h.persists[0].value.sitting.SLV, before.SLV, 'the sitting position');
  assert.ok(Math.abs(h.persists[0].value.out.SLV - after.SLV) <= 2, 'the out position as read');
});


test('auto start/stop at a light (driving throughout, the car rolls, stops in D, pulls away): nothing moves', () => {
  const h = new Harness({ core: AUTOMATIC, car: { car: { cond: READY, gear: P, speedKmh: 0 } } });
  h.at(500, () => h.car.set({ cond: DRIVING }, h.t));                       // switched on
  h.at(1500, () => h.car.set({ gear: D }, h.t));
  h.at(2000, () => h.car.set({ speedKmh: 12 }, h.t));
  h.at(6000, () => h.car.set({ speedKmh: 0 }, h.t));                        // at the light; the engine stops
  h.at(9000, () => h.car.set({ speedKmh: 0.36 }, h.t));                     // pulls away
  h.at(9500, () => h.car.set({ speedKmh: 20 }, h.t));
  h.at(12000, () => h.car.set({ speedKmh: 0 }, h.t));
  h.at(13000, () => h.car.set({ gear: P }, h.t));                           // parked, engine still on
  h.run(20000);
  assert.deepStrictEqual(h.car.jobs, [], 'no motor job');
  assert.deepStrictEqual(h.statuses, ['starting', 'ready']);
  assert.deepStrictEqual(h.persists, []);
});

test('switch-off in D (standing, not in P): nothing moves', () => {
  const h = new Harness({ core: AUTOMATIC, car: { car: { cond: DRIVING, gear: D, speedKmh: 0 } } });
  switchOffAt(h, 2000);
  h.run(8000);
  assert.deepStrictEqual(h.car.jobs, []);
  assert.deepStrictEqual(h.statuses, ['starting', 'ready']);
});

test('switch-off in P while still rolling: nothing moves', () => {
  const h = new Harness({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0.8 } } });
  switchOffAt(h, 2000);
  h.run(8000);
  assert.deepStrictEqual(h.car.jobs, []);
});

test('easy exit off: switch-off in P moves nothing, the app sees off', () => {
  const h = standingInP({ settings: { enabled: false } });
  switchOffAt(h, 2000);
  h.run(8000);
  assert.deepStrictEqual(h.car.jobs, []);
  assert.deepStrictEqual(h.statuses, ['off']);
});

test('a second switch-off while out moves nothing more', () => {
  const h = standingInP();
  switchOffAt(h, 1000);
  h.at(7000, () => h.car.set({ doorDR: 1 }, h.t));        // the door open: the switch-on is no return
  h.at(8000, () => h.car.set({ cond: READY }, h.t));
  switchOffAt(h, 9000);
  h.run(16000);
  assert.strictEqual(h.car.jobs.filter((j) => j.dir === 0).length, 1, 'one move, one STOP');
  assert.strictEqual(h.persists.length, 1);
});

test('a seat that does not move (stuck), with the no-progress rule off: each try ends at its deadline with a ' +
  'STOP; nothing runs on; Fault after the third', () => {
  const h = standingInP({ core: { motion: { stallCounts: 0 } },
    car: { car: { cond: DRIVING, gear: P, speedKmh: 0 }, rates: { SLV: [0, 0] } } });
  switchOffAt(h, 1000);
  h.run(60000);
  assert.ok(/^fault: deadline/.test(h.status), h.status);
  assert.strictEqual(tries(h).length, 3);
  const stops = h.car.jobs.filter((j) => j.dir === 0);
  assert.ok(stops.length >= 1, 'a STOP');
  // the deadline: 3 s plus the distance at 30 counts/s
  assert.ok(stops[0].t < 1000 + 500 + 3000 + 200 / 30 * 1000 + 300, 'by the deadline (' + stops[0].t + ')');
  assertMotorsStopped(h);
  assert.notStrictEqual(h.statuses[h.statuses.length - 1], 'exiting');
  assert.ok(h.logs.some((l) => /deadline/.test(l)), h.logs.join('\n'));
});

test('easy exit switched off during the exit: the seat stops at once (STOP), the positions are kept', () => {
  const h = standingInP();
  switchOffAt(h, 1000);
  h.at(2500, () => h.settings({ enabled: false }));
  h.run(10000);
  const stop = h.car.jobs.filter((j) => j.dir === 0)[0];
  assert.ok(stop && stop.t - 2500 <= 300, 'STOP within a round trip (' + (stop && stop.t - 2500) + ' ms)');
  assertMotorsStopped(h);
  assert.deepStrictEqual(h.statuses.slice(-1), ['off']);
  assert.strictEqual(h.persists.length, 1, 'the sitting position is kept');
  assert.strictEqual(h.persists[0].value.sitting.SLV, 33000);
});

test('a STOP waits for the answer in flight and goes out in the same step as it arrives (urgent), before ' +
  'anything queued; no motor runs on and nothing is dropped by the gateway', () => {
  const h = standingInP();
  switchOffAt(h, 1000);
  h.at(1550, () => h.settings({ enabled: false }));   // the motor job sent at 1400 is answered at 1600
  h.run(10000);
  const urgent = h.sent.filter((x) => / urgent$/.test(x.line));
  assert.ok(urgent.length >= 1);
  assert.strictEqual(urgent[0].t, 1600, 'sent when the answer in flight arrived, not before');
  assert.deepStrictEqual(h.car.dropped, [], 'no request sent while another was unanswered');
  assert.ok(jobsSent(h).every((j) => j.t < 1550), 'no motor job issued once the stop was asked for');
  assertMotorsStopped(h);
});

test('worst case from a stop event to the module receiving STOP: 290 ms measured here (300 ms bound: one 200 ms ' +
  'round trip for the answer in flight, then the module acts 100 ms after the STOP)', () => {
  let worst = 0;
  let worstSent = 0;
  for (let at = 1450; at <= 2600; at += 10) {
    const h = standingInP();
    switchOffAt(h, 1000);
    h.at(at, () => h.settings({ enabled: false }));
    h.run(6000);
    const stop = h.car.jobs.filter((j) => j.dir === 0)[0];
    const sent = h.sent.filter((x) => x.t >= at && / urgent$/.test(x.line))[0];
    assert.ok(stop && sent, 'a STOP reached the module at ' + at);
    worst = Math.max(worst, stop.t - at);
    worstSent = Math.max(worstSent, sent.t - at);
    assert.deepStrictEqual(h.car.dropped, [], 'nothing dropped at ' + at);
    assert.strictEqual(h.status, 'off', 'at ' + at);
    assertMotorsStopped(h);
  }
  assert.ok(worst <= 300, 'worst from the stop event to the module acting on STOP: ' + worst + ' ms');
  assert.ok(worstSent <= 200, 'worst from the stop event to the STOP going out: ' + worstSent + ' ms');
});

test('a STOP goes out anyway when the request in flight is not answered within 500 ms, and an unanswered STOP is ' +
  'resent every 700 ms (not after 3 s) until answered', () => {
  const h = standingInP();
  switchOffAt(h, 1000);
  h.at(1500, () => { h.car.o.silentGateway = true; });   // the read sent at 1600 is never answered
  h.at(1610, () => h.settings({ enabled: false }));
  h.at(3100, () => { h.car.o.silentGateway = false; });
  h.run(15000);
  const urgent = h.sent.filter((x) => x.t >= 1610 && / urgent$/.test(x.line)).map((x) => x.t);
  assert.ok(urgent.length >= 3, 'STOP resent: ' + JSON.stringify(urgent));
  assert.ok(urgent[0] - 1610 <= 500, 'STOP went out within the 500 ms bound (' + (urgent[0] - 1610) + ' ms)');
  for (let i = 1; i < urgent.length; i++) {
    assert.ok(urgent[i] - urgent[i - 1] >= 600 && urgent[i] - urgent[i - 1] <= 800,
      'resent about every 700 ms, not 3 s: ' + JSON.stringify(urgent));
  }
  assert.strictEqual(h.status, 'off');
  assert.strictEqual(h.state.motion, null, 'the move ended once the STOP was answered');
  assertMotorsStopped(h);
});

test('a STOP that takes 2.8 s to be answered is resent meanwhile but not abandoned: the move stops and ends', () => {
  const h = standingInP({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0 }, stopMs: 2800 } });
  switchOffAt(h, 1000);
  h.at(2500, () => h.car.set({ cond: READY }, h.t));
  h.run(12000);
  const urgent = h.sent.filter((x) => / urgent$/.test(x.line)).map((x) => x.t);
  assert.ok(urgent.length >= 2, 'resent while unanswered: ' + JSON.stringify(urgent));
  assert.strictEqual(h.car.jobs.filter((j) => j.dir === 0).length, 1, 'one STOP carried out');
  assert.ok(!h.logs.some((l) => /no answer/.test(l)), 'the long STOP answer was accepted: ' + h.logs.join('\n'));
  assert.strictEqual(h.status, 'out');
  assertMotorsStopped(h);
});

test('after a STOP\'s answer, position reads confirm the axis stands still; if it still moves, STOP again, and the ' +
  'move ends only once it stands still', () => {
  const h = standingInP({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0 }, stopsIgnored: 1 } });
  switchOffAt(h, 1000);
  h.at(2500, () => h.car.set({ cond: READY }, h.t));
  h.run(3700);
  assert.ok(h.state.motion, 'still confirming after the ignored STOP');
  assert.ok(/still moving after STOP/.test(h.logs.join('\n')), 'the confirmation caught it: ' + h.logs.join('\n'));
  h.run(12000);
  const urgent = h.sent.filter((x) => / urgent$/.test(x.line)).map((x) => x.t);
  assert.ok(urgent.length >= 2, 'STOP sent again: ' + JSON.stringify(urgent));
  assert.strictEqual(h.status, 'out');
  assert.strictEqual(h.state.motion, null, 'ended only once it stood still');
  assertMotorsStopped(h);
});

// --- interruptions and faults ------------------------------------------------------------------------------------

// Each try of a move, as the time it opened the extended session: [t]. The same request sent again while it is
// unanswered (nothing else sent in between, inside its 3 s) is not another try.
function tries(h) {
  const r = [];
  let open = false;
  h.sent.filter((x) => /^call /.test(x.line)).forEach((x) => {
    if (!/ f26d10000001000000010300( |$)/.test(x.line)) { open = false; return; }
    if (!open || x.t - r[r.length - 1] >= 3000) r.push(x.t);
    open = true;
  });
  return r;
}

// A stop by the position check for motion we didn't drive: the seat switch, or (fore-aft forward with no switch
// signal heard, which positions can't tell from a fold) the seat moving by itself.
const STOPPED_BY_ITSELF = /seat switch|the seat moved by itself/;

// The first STOP the module got at or after t.
function stopAfter(h, t) { return h.car.jobs.filter((j) => j.dir === 0 && j.t >= t)[0]; }

test('exit: a switch-on during the exit stops the seat at once and keeps the sitting position (Out); the next ' +
  'return event returns it there', () => {
  const h = standingInP({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0 } } });
  switchOffAt(h, 1000);
  h.at(2500, () => h.car.set({ cond: READY }, h.t));
  h.run(8000);
  const stop = stopAfter(h, 2500);
  assert.ok(stop && stop.t - 2500 <= 300, 'STOP within a round trip (' + (stop && stop.t - 2500) + ' ms)');
  assertMotorsStopped(h);
  assert.ok(33000 - h.seat().SLV > 20 && 33000 - h.seat().SLV < 150, 'stopped part way: ' + h.seat().SLV);
  assert.strictEqual(h.status, 'out: buckle again');
  assert.strictEqual(h.persists.length, 1);
  assert.strictEqual(h.persists[0].value.sitting.SLV, 33000, 'the sitting position kept');
  assert.ok(h.car.jobs.every((j) => j.t < 4000), 'the switch-on during the exit is no return event');
  h.at(9000, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(10000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(20000);
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned to 33000: ' + h.seat().SLV);
});

test('exit: losing standing during the exit (out of P, rolling, or the gear gone silent for over 2 s) stops the ' +
  'seat and keeps the sitting position (Out)', () => {
  [{ what: 'gear D', at: 2500, fn: (h) => h.car.set({ gear: D }, h.t), within: 300 },
    { what: 'rolling', at: 2500, fn: (h) => h.car.set({ speedKmh: 0.8 }, h.t), within: 300 },
    // the gear repeats every 500 ms: silent from 2400, the last P heard by 2400 is stale after 4400
    { what: 'gear silent', at: 2400, fn: (h) => h.car.quiet(['gear'], true), within: 2000 + 300 }].forEach((c) => {
    const h = standingInP({ core: { saved: { automatic: true }, motion: { stallCounts: 0 } },
      car: { car: { cond: DRIVING, gear: P, speedKmh: 0 }, rates: { SLV: [20, 20] } } });
    switchOffAt(h, 1000);
    h.at(c.at, c.fn);
    h.run(15000);
    const stop = stopAfter(h, c.at);
    assert.ok(stop && stop.t - c.at <= c.within, c.what + ': STOP in time (' + (stop && stop.t - c.at) + ' ms)');
    assertMotorsStopped(h);
    assert.strictEqual(h.status, 'out', c.what);
    assert.strictEqual(h.persists[0].value.sitting.SLV, 33000, c.what + ': the sitting position kept');
    assert.ok(33000 - h.seat().SLV < 150, c.what + ': stopped part way: ' + h.seat().SLV);
  });
});

test('seat switch during the exit (fore-aft against the move, or another axis): the seat stops at once, Out, the ' +
  'sitting position kept', () => {
  [{ axis: 'SLV', dir: 1 }, { axis: 'SHV', dir: 2 }].forEach((c) => {
    const h = standingInP();
    switchOffAt(h, 1000);
    h.at(2500, () => h.car.seatSwitch(c.axis, c.dir, h.t, 1500));
    h.run(15000);
    const stop = stopAfter(h, 2500);
    assert.ok(stop && stop.t - 2500 <= 700, c.axis + ': STOP at once (' + (stop && stop.t - 2500) + ' ms)');
    assert.strictEqual(h.status, 'out', c.axis);
    assert.strictEqual(h.persists[0].value.sitting.SLV, 33000, c.axis + ': the sitting position kept');
    assert.ok(h.car.jobs.filter((j) => j.dir !== 0).every((j) => j.t < 2500 + 700), c.axis + ': no motor job after it');
    assert.ok(h.logs.some((l) => STOPPED_BY_ITSELF.test(l)), h.logs.join('\n'));
  });
});

test('a brief tap of the seat switch (200-400 ms) against a rearward exit ends the move as the seat switch: STOP, ' +
  'no further motor job, whatever the driver does next', () => {
  [{ ms: 200, at: 1600 }, { ms: 200, at: 1800 }, { ms: 300, at: 2200 }, { ms: 400, at: 1700 }].forEach((c) => {
    const h = standingInP();
    switchOffAt(h, 1000);
    h.at(c.at, () => h.car.seatSwitch('SLV', 1, h.t, c.ms));
    // whatever the driver does next (a switch-on during the stopped move starts no return, and no motor job)
    h.at(c.at + 1000, () => h.car.set({ cond: READY }, h.t));
    h.run(15000);
    assert.strictEqual(h.status, 'out', JSON.stringify(c) + ': ' + h.logs.join('\n'));
    assert.ok(h.logs.some((l) => STOPPED_BY_ITSELF.test(l)), JSON.stringify(c) + ': seat switch: ' + h.logs.join('\n'));
    assert.ok(!h.logs.some((l) => /end stop/.test(l)), JSON.stringify(c) + ': not the end stop: ' + h.logs.join('\n'));
    assert.deepStrictEqual(h.persists[h.persists.length - 1].value.sitting.SLV, 33000, 'sitting kept');
    const stop = stopAfter(h, c.at);
    assert.ok(stop, JSON.stringify(c) + ': a STOP');
    assert.ok(jobsSent(h).every((j) => j.t <= stop.t), JSON.stringify(c) + ': no motor job after the STOP');
    assertMotorsStopped(h);
  });
});

// A front backrest folded during the exit: the module drives the seat forward by itself (~360 counts, ~8 s), and
// our STOPs and jobs do nothing until it ends.
function foldAt(h, t, seat) {
  h.at(t, () => h.car.driveTo('SLV', h.seat(seat).SLV + 360, h.t, seat));
}

const FOLD_LOG = /the seat moved by itself \(a backrest fold\?\): stop/;

test('a front backrest fold during the exit (the seat drives forward by itself, no switch press heard) stops it as ' +
  'the seat switch, each seat, whatever "Disabled with rear passengers" says: STOP, Out, the sitting position kept, ' +
  'no further job, no Fault count, nothing learned, and the log names the fold', () => {
  [true, false].forEach((rearBlock) => {
    const what = 'rearBlock ' + rearBlock;
    const h = standingInP({ settings: { rearBlock: rearBlock } });
    h.run(500);
    const learned = JSON.stringify(h.state.learned);
    switchOffAt(h, 1000);
    foldAt(h, 2500);
    h.run(15000);
    const stop = stopAfter(h, 2500);
    assert.ok(stop && stop.t - 2500 <= 700, what + ': STOP at once (' + (stop && stop.t - 2500) + ' ms)');
    assert.ok(jobsSent(h).every((j) => j.t <= stop.t), what + ': no motor job after the STOP');
    assert.strictEqual(h.status, 'out', what + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.persists[h.persists.length - 1].value.sitting.SLV, 33000, what + ': the sitting position kept');
    assert.strictEqual(h.state.failures, 0, what + ': no Fault count');
    assert.strictEqual(JSON.stringify(h.state.learned), learned, what + ': nothing learned');
    assert.ok(h.logs.some((l) => FOLD_LOG.test(l)), what + ': ' + h.logs.join('\n'));
    assert.ok(!h.logs.some((l) => /seat switch/.test(l)), what + ': not logged as the seat switch: ' + h.logs.join('\n'));

    const p = passengerHarness({ settings: { passenger: { rearBlock: rearBlock } } });
    p.run(500);
    const plearned = JSON.stringify(p.state.passenger.learned);
    p.at(1000, () => p.car.set({ beltPS: 0 }, p.t));
    foldAt(p, 2500, 'passenger');
    p.run(15000);
    const pstop = stopAfter(p, 2500);
    assert.ok(pstop && pstop.seat === 'passenger' && pstop.t - 2500 <= 700, what + ': passenger STOP at once');
    assert.ok(jobsSent(p).every((j) => j.t <= pstop.t), what + ': no passenger motor job after the STOP');
    assert.strictEqual(p.pstatus, 'out', what + ': passenger: ' + p.logs.join('\n'));
    assert.strictEqual(p.state.passenger.sitting.SLV, 33000, what + ': passenger sitting position kept');
    assert.strictEqual(p.state.passenger.failures, 0, what + ': passenger: no Fault count');
    assert.strictEqual(JSON.stringify(p.state.passenger.learned), plearned, what + ': passenger: nothing learned');
    assert.ok(p.logs.some((l) => FOLD_LOG.test(l)), what + ': passenger: ' + p.logs.join('\n'));
    assert.ok(!p.logs.some((l) => /seat switch/.test(l)), what + ': passenger: not the seat switch: ' + p.logs.join('\n'));
    assert.strictEqual(p.seat('driver').SLV, 33000, what + ': the driver seat untouched');
  });
});

test('the same forward drive during the exit with the seat switch\'s forward press heard is the seat switch, each ' +
  'seat: STOP, Out, the sitting position kept, logged as the seat switch and not as a fold; the press held on while ' +
  'the seat moves on is then judged by the read once let go (ready)', () => {
  const h = standingInP();
  switchOffAt(h, 1000);
  h.at(2500, () => h.car.set({ seatDR: [[0, 1]] }, h.t));
  foldAt(h, 2500);
  h.at(10000, () => h.car.set({ seatDR: null }, h.t));
  h.run(9000);
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  assert.strictEqual(h.persists[h.persists.length - 1].value.sitting.SLV, 33000, 'the sitting position kept');
  assert.ok(h.logs.some((l) => /^\d+ the seat switch: stop/.test(l)), h.logs.join('\n'));
  assert.ok(!h.logs.some((l) => FOLD_LOG.test(l)), 'not a fold: ' + h.logs.join('\n'));
  h.run(15000);
  assert.strictEqual(h.status, 'ready', 'after the release: ' + h.logs.join('\n'));

  const p = passengerHarness();
  p.at(1000, () => p.car.set({ beltPS: 0 }, p.t));
  p.at(2500, () => p.car.set({ seatPS: [[0, 1]] }, p.t));
  foldAt(p, 2500, 'passenger');
  p.at(10000, () => p.car.set({ seatPS: null }, p.t));
  p.run(9000);
  assert.strictEqual(p.pstatus, 'out', 'passenger: ' + p.logs.join('\n'));
  assert.strictEqual(p.state.passenger.sitting.SLV, 33000, 'passenger sitting position kept');
  assert.ok(p.logs.some((l) => /^\d+ passenger: the seat switch: stop/.test(l)), 'passenger: ' + p.logs.join('\n'));
  assert.ok(!p.logs.some((l) => FOLD_LOG.test(l)), 'passenger: not a fold: ' + p.logs.join('\n'));
  p.run(15000);
  assert.strictEqual(p.pstatus, 'ready', 'passenger: after the release: ' + p.logs.join('\n'));
});

// Out with the seat 200 back; the driver back in (door shut, unbuckled) at 20 s, ready for a buckle to return it.
function outReady(opts) {
  const h = standingInPBuckled(opts);
  outAndBackIn(h);
  return h;
}

// --- a return waits while the seat module moves the seat by itself (a backrest fold and its raise) -------------------

// The front backrest folded at t and raised `raise` ms after the module's forward drive ended (it drives forward
// ~360 counts, ~8 s, and back exactly): the fold's Check Control ID while folded (the car sends it only while on),
// the forward drive 1.2 s after the fold and the drive back 0.6 s after the raise, so that the module's first
// position event (the sim's comes 1 s into a drive) is 2.2 s after the fold and 1.6 s after the raise, as on the car
// (visit 2: 2.17 s and 1.56 s). -> { t, forwardEnd, raisedAt, backAt, backEnd }, filled in as the run reaches them.
function foldAndRaise(h, t, raise, seat) {
  const f = { t: t };
  const field = seat === 'passenger' ? 'foldPS' : 'foldDR';
  const set = (v) => { const p = {}; p[field] = v; h.car.set(p, h.t); };
  h.at(t, () => set(true));
  h.at(t + 1200, () => {
    f.from = h.seat(seat).SLV;
    f.forwardEnd = Math.ceil(h.car.driveTo('SLV', f.from + 360, h.t, seat));
    f.raisedAt = f.forwardEnd + raise;
    f.backAt = f.raisedAt + 600;
    h.at(f.raisedAt, () => set(false));
    h.at(f.backAt, () => { f.backEnd = Math.ceil(h.car.driveTo('SLV', f.from, h.t, seat)); });
  });
  return f;
}

const MODULE_WAIT = /waits for the seat module/;

test('a driver\'s buckle while the seat module drives the seat back after a backrest raise (car off: its own ' +
  'position events only) waits until they have been still for 2 s, then returns to where the driver sat; plain ' +
  'Out meanwhile, logged', () => {
  const h = outReady();
  const f = foldAndRaise(h, 22000, 3000);
  h.run(f.t + 100);
  h.at(38000, () => h.car.set({ beltDR: 1 }, h.t));   // during the drive back (about 36.4 to 43.4 s)
  h.run(38100);
  assert.ok(h.car.c.beltDR === 1 && f.backAt < 38000 && f.backEnd > 39000, 'the buckle came during the drive back: ' +
    JSON.stringify(f));
  assert.strictEqual(h.status, 'out', 'plain Out while it waits: ' + h.logs.join('\n'));
  assert.ok(h.logs.some((l) => MODULE_WAIT.test(l)), h.logs.join('\n'));
  h.run(60000);
  const first = jobsSent(h).filter((j) => j.t >= 38000)[0];
  assert.ok(first && first.t >= f.backEnd + 2000, 'no motor job until 2 s after the module stopped (' + f.backEnd +
    '): ' + JSON.stringify(first) + '\n' + h.logs.join('\n'));
  assert.ok(first.t <= f.backEnd + 2000 + 1000 + 800, 'and then at once: ' + first.t);
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned: ' + h.seat().SLV);
});

// The passenger Out (car on, the seat 200 back): unbuckled at 1.5 s, the exit done by about 9 s.
function passengerOut(o) {
  const h = passengerHarness(o);
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(11000);
  assert.strictEqual(h.pstatus, 'out', h.pstatus + '\n' + h.logs.join('\n'));
  return h;
}

test('passenger, car on: a buckle after the fold message went away but before the seat module\'s drive back has ' +
  'sent anything waits too (the 2 s count from the fold going away), until the drive back has been still for 2 s', () => {
  const h = passengerOut();
  const f = foldAndRaise(h, 12000, 3000, 'passenger');
  h.run(f.t + 2100);
  h.at(f.raisedAt + 700, () => h.car.set({ beltPS: 1 }, h.t));   // the fold gone, the drive back not yet begun
  h.run(f.raisedAt + 800);
  assert.ok(h.logs.some((l) => /^\d+ passenger: passenger buckled, door shut: waits for the seat module/.test(l)), h.logs.join('\n'));
  h.run(f.raisedAt + 30000);
  const first = jobsSent(h).filter((j) => j.t >= f.raisedAt)[0];
  assert.ok(first && first.t >= f.backEnd + 2000, 'no motor job until 2 s after the drive back (' + f.backEnd + '): ' +
    JSON.stringify(first) + '\n' + h.logs.join('\n'));
  assert.strictEqual(h.pstatus, 'ready', h.logs.join('\n'));
  assert.ok(Math.abs(h.seat('passenger').SLV - 33000) <= TOLERANCE, 'returned: ' + h.seat('passenger').SLV);
});

test('a fold heard for a seat during its move (car on) stops it as the seat switch: the passenger\'s exit and ' +
  'return, the driver\'s return; STOP, Out, the sitting position kept, no Fault count, the other seat untouched', () => {
  const FOLD_STOP = /the backrest folded: stop/;
  // the passenger's exit
  const e = passengerHarness();
  e.at(1500, () => e.car.set({ beltPS: 0 }, e.t));
  e.at(2600, () => e.car.set({ foldPS: true }, e.t));
  e.run(12000);
  const estop = stopAfter(e, 2600);
  assert.ok(estop && estop.seat === 'passenger' && estop.t - 2600 <= 300, 'exit: STOP at once: ' + JSON.stringify(estop));
  assert.ok(jobsSent(e).every((j) => j.t <= estop.t), 'exit: no motor job after the STOP');
  assert.strictEqual(e.pstatus, 'out', 'exit: ' + e.logs.join('\n'));
  assert.strictEqual(e.state.passenger.sitting.SLV, 33000, 'exit: the sitting position kept');
  assert.strictEqual(e.state.passenger.failures, 0, 'exit: no Fault count');
  assert.ok(e.logs.some((l) => /^\d+ passenger: the backrest folded: stop/.test(l)), 'exit: ' + e.logs.join('\n'));
  // the passenger's return
  const r = passengerOut();
  r.at(12000, () => r.car.set({ beltPS: 1 }, r.t));
  r.at(13000, () => r.car.set({ foldPS: true }, r.t));
  r.run(25000);
  const rstop = stopAfter(r, 13000);
  assert.ok(rstop && rstop.t - 13000 <= 300, 'return: STOP at once: ' + JSON.stringify(rstop) + '\n' + r.logs.join('\n'));
  assert.ok(jobsSent(r).some((j) => j.t >= 12000 && j.t < 13000), 'return: it had started');
  assert.ok(jobsSent(r).every((j) => j.t <= rstop.t), 'return: no motor job after the STOP');
  assert.strictEqual(r.pstatus, 'out: buckle again', 'return: Out, buckled with the door shut: ' + r.logs.join('\n'));
  assert.strictEqual(r.state.passenger.sitting.SLV, 33000, 'return: the sitting position kept');
  assert.strictEqual(r.state.passenger.failures, 0, 'return: no Fault count');
  assert.ok(r.logs.some((l) => FOLD_STOP.test(l)), 'return: ' + r.logs.join('\n'));
  // the driver's return after a switch-on
  const d = outReady();
  d.at(25000, () => d.car.set({ cond: READY }, d.t));
  d.at(25900, () => d.car.set({ foldDR: true }, d.t));
  d.run(40000);
  const dstop = stopAfter(d, 25900);
  assert.ok(jobsSent(d).some((j) => j.t >= 25000 && j.t < 25900), 'driver: the return had started');
  assert.ok(dstop && dstop.t - 25900 <= 300, 'driver: STOP at once: ' + JSON.stringify(dstop) + '\n' + d.logs.join('\n'));
  assert.strictEqual(d.status, 'out', 'driver: ' + d.logs.join('\n'));
  assert.strictEqual(d.state.sitting.SLV, 33000, 'driver: the sitting position kept');
  assert.ok(d.logs.some((l) => /^\d+ the backrest folded: stop/.test(l)), 'driver: ' + d.logs.join('\n'));
  assert.ok(d.car.jobs.every((j) => j.seat === 'driver'), 'the passenger seat untouched');
});

test('a return event that has waited 20 s with the seat module still moving the seat is dropped: nothing moves, ' +
  'the seat stays Out; a new buckle once the module is still returns it', () => {
  const h = outReady();
  // the module keeps driving the driver's seat forward from 22 s to 50 s
  h.at(22000, () => h.car.seatSwitch('SLV', 1, h.t, 28000));
  h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(44900);
  assert.ok(h.logs.some((l) => MODULE_WAIT.test(l)), h.logs.join('\n'));
  assert.ok(!h.logs.some((l) => /waited 20 s: no return/.test(l)), 'not before 20 s');
  h.run(45100);
  assert.ok(h.logs.some((l) => /^45000 the seat module still moves the seat after the return waited 20 s: no return/.test(l)),
    h.logs.join('\n'));
  h.run(70000);
  assert.deepStrictEqual(jobsSent(h).filter((j) => j.t >= 25000), [], 'nothing moved');
  assert.strictEqual(h.status, 'out');
  h.at(71000, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(72000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(100000);   // back from about 34070, some 21 s
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned: ' + h.seat().SLV);
});

test('a return event waiting for the seat module is forgotten as the door wait is: the seat switch, a memory ' +
  'button, Disabled, a sleep, a profile change, a switch-off (the passenger\'s too); nothing moves once the module ' +
  'is still', () => {
  const withProfile = { car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0, profile: 0 } } };
  [['the seat switch', (h) => { h.car.set({ seatDR: [[1, 1]] }, h.t); h.at(h.t + 200, () => h.car.set({ seatDR: null }, h.t)); }],
    ['memory 1', (h) => { h.car.set({ seatDR: [[9, 1]] }, h.t); h.at(h.t + 200, () => h.car.set({ seatDR: null }, h.t)); }],
    ['disabled', (h) => { h.settings({ enabled: false }); h.at(h.t + 500, () => h.settings({ enabled: true })); }],
    ['woke from a sleep', (h) => h.sleep(h.t, 60000)],
    ['the profile change', (h) => h.car.set({ profile: 10 }, h.t), withProfile]].forEach((c) => {
    const h = outReady(c[2]);
    foldAndRaise(h, 22000, 3000);
    h.at(38000, () => h.car.set({ beltDR: 1 }, h.t));
    h.at(39000, () => c[1](h));
    h.run(60000);
    assert.ok(h.logs.some((l) => MODULE_WAIT.test(l)), c[0] + ': it waited: ' + h.logs.join('\n'));
    assert.ok(h.logs.some((l) => l.indexOf(c[0]) >= 0 && /no longer waits for the seat module/.test(l)),
      c[0] + ': forgotten: ' + h.logs.join('\n'));
    assert.deepStrictEqual(jobsSent(h).filter((j) => j.t >= 38000), [], c[0] + ': nothing moved');
  });
  const p = passengerOut();
  const f = foldAndRaise(p, 12000, 3000, 'passenger');
  p.run(f.t + 1300);
  p.at(f.backAt + 1000, () => p.car.set({ beltPS: 1 }, p.t));
  p.at(f.backAt + 2000, () => p.car.set({ cond: ENDING }, p.t));
  p.run(f.backAt + 30000);
  assert.ok(p.logs.some((l) => /^\d+ passenger: switched off: the return no longer waits for the seat module/.test(l)),
    'passenger: ' + p.logs.join('\n'));
  assert.deepStrictEqual(jobsSent(p).filter((j) => j.t >= f.t), [], 'passenger: nothing moved');
});

test('the Check Control subscription is optional: refused or never answered, easy exit still becomes ready, and a ' +
  'return still waits for the seat module\'s own position events; a refused seat subscription is logged as losing ' +
  'both the seat switch and the module\'s positions', () => {
  [{ what: 'refused', car: { refuseSubs: ['0xb51b'] } }, { what: 'never answered', car: { silentSubs: ['0xb51b'] } }]
    .forEach((c) => {
      const h = new Harness({ core: AUTOMATIC, car: Object.assign({ car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1,
        doorDR: 0 } }, c.car) });
      h.run(1000);
      assert.deepStrictEqual(h.statuses, ['starting', 'ready'], c.what + ': ' + h.logs.join('\n'));
      if (c.what === 'refused') {
        assert.ok(h.logs.some((l) => /subscribe checkControl: subscription refused .*\(optional: a backrest fold is not heard/.test(l)),
          h.logs.join('\n'));
      }
      outAndBackIn(h);
      const f = foldAndRaise(h, 22000, 3000);
      h.at(38000, () => h.car.set({ beltDR: 1 }, h.t));
      h.run(60000);
      const first = jobsSent(h).filter((j) => j.t >= 38000)[0];
      assert.ok(first && first.t >= f.backEnd + 2000, c.what + ': waited for the positions: ' + JSON.stringify(first));
      assert.strictEqual(h.status, 'ready', c.what + ': ' + h.logs.join('\n'));
    });
  const s = standingInP({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0 }, refuseSubs: ['0xb512'] } });
  s.run(1000);
  assert.ok(s.logs.some((l) => /subscribe seat: .*a return does not wait for the seat module's own moves/.test(l)), s.logs.join('\n'));
});

// A fold fixture (fixtures/visit2-fold.tsv, visit8-fold-off.tsv; their headers have the timelines) replayed with the
// driver's seat Out (restored, and the seat where the exit left it): the condition, the seat module's own positions
// and the Check Control list come from the recording; the simulated car adds the rest (standing in P, the doors shut,
// the driver unbuckled) and its seat moves only with our jobs.
function replayFold(file) {
  const rec = loadRecording(path.join(__dirname, 'fixtures', file));
  const h = new Harness({ wall0: rec.wall0, core: { saved: { automatic: true, sitting: { SLV: 33000 }, out: { SLV: 32800 } } },
    car: { quiet: ['cond', 'interlock', 'checkControl'], seat: { SLV: 32800 },
      car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0 } } });
  h.replay(rec.events);
  return h;
}

test('visit 8 F replayed (car off, no fold message): the driver\'s buckle during the module\'s drive back after the ' +
  'raise (59.8 to 63.8 s) waits until its positions have been still for 2 s, then the seat returns', () => {
  const h = replayFold('visit8-fold-off.tsv');
  h.at(61000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(61100);
  assert.ok(h.logs.some((l) => /^61000 driver buckled, door shut: waits for the seat module .*moved by itself/.test(l)),
    h.logs.join('\n'));
  h.run(80000);
  const first = jobsSent(h).filter((j) => j.t >= 61000)[0];
  assert.ok(first && first.t >= 63794 + 2000 && first.t <= 63794 + 2000 + 800, 'the return 2 s after the last ' +
    'position event (63794): ' + JSON.stringify(first));
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned: ' + h.seat().SLV);
});

test('visit 2 replayed (car on): a driver\'s buckle after the driver\'s raise (208.4 s) but before the module\'s ' +
  'first position event (209.2 s) waits, until the drive back (to 218.2 s) has been still for 2 s; the next fold ' +
  '(222.8 s) stops that return as the seat switch; the passenger\'s drive back does not hold the driver\'s return', () => {
  const h = replayFold('visit2-fold.tsv');
  h.at(208800, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(208900);
  assert.ok(h.logs.some((l) => /^208800 driver buckled, door shut: waits for the seat module/.test(l)), h.logs.join('\n'));
  h.run(222700);
  const first = jobsSent(h).filter((j) => j.t >= 208800)[0];
  assert.ok(first && first.t >= 218153 + 2000 && first.t <= 218153 + 2000 + 800, 'the return 2 s after the last ' +
    'position event (218153): ' + JSON.stringify(first));
  assert.strictEqual(h.status, 'returning', h.logs.join('\n'));
  h.run(240000);
  const stop = stopAfter(h, 222792);
  assert.ok(stop && stop.t - 222792 <= 300, 'STOP at the fold: ' + JSON.stringify(stop));
  assert.ok(jobsSent(h).every((j) => j.t <= stop.t), 'no motor job after it');
  assert.ok(h.logs.some((l) => /^222792 the backrest folded: stop/.test(l)), h.logs.join('\n'));
  assert.strictEqual(h.status, 'out: buckle again', 'Out with the sitting position kept: ' + h.logs.join('\n'));
  assert.strictEqual(h.state.sitting.SLV, 33000);

  const p = replayFold('visit2-fold.tsv');
  p.at(70000, () => p.car.set({ beltDR: 1 }, p.t));   // the passenger's drive back, 68146 to 75149
  p.run(80000);
  const pfirst = jobsSent(p).filter((j) => j.t >= 70000)[0];
  assert.ok(pfirst && pfirst.t - 70000 <= 800, 'the driver returns at once: ' + JSON.stringify(pfirst) + '\n' + p.logs.join('\n'));
});

test('interrupted return (the driver\'s door opens): the seat stops at once, Out; shutting the door returns nothing ' +
  '(the door wait does not apply after a door stop); the next buckle returns it to the original sitting position', () => {
  const h = outReady();
  h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
  h.at(26500, () => h.car.set({ doorDR: 1 }, h.t));
  h.run(30000);
  const stop = stopAfter(h, 26500);
  assert.ok(stop && stop.t - 26500 <= 300, 'STOP within a round trip (' + (stop && stop.t - 26500) + ' ms)');
  assert.strictEqual(h.status, 'out');
  assert.ok(33000 - h.seat().SLV > 20, 'stopped short: ' + h.seat().SLV);
  h.at(31000, () => h.car.set({ doorDR: 0 }, h.t));
  h.at(32000, () => h.car.set({ beltDR: 0 }, h.t));
  h.run(40000);
  assert.ok(h.car.jobs.every((j) => j.t < 30000), 'shutting the door alone returns nothing');
  h.at(41000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(50000);
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned to 33000: ' + h.seat().SLV);
  assert.strictEqual(h.status, 'ready');
  assertMotorsStopped(h);
});

const SWITCH_READY = /^\d+ the seat switch during the return: ready$/;

test('the seat switch during the return (by its signal or by the positions): the seat stops at once and is ready ' +
  'where it stopped (saved, logged); the next buckle returns nothing', () => {
  [{ what: 'height switch by the positions', press: (h) => h.car.seatSwitch('SHV', 1, h.t, 1000) },
    { what: 'signal, fore-aft', pairs: [[0, 2]] }, { what: 'signal, height', pairs: [[1, 1]] },
    { what: 'signal, backrest', pairs: [[2, 2]] }, { what: 'signal, tilt', pairs: [[3, 2]] },
    { what: 'memory 1', pairs: [[9, 1]] }, { what: 'memory 2', pairs: [[9, 2]] }].forEach((c) => {
    const h = outReady();
    h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
    if (c.press) h.at(26500, c.press);
    else seatSignal(h, 'driver', c.pairs, 26500, 600);
    h.run(30000);
    const stop = stopAfter(h, 26500);
    assert.ok(stop && stop.t - 26500 <= 700, c.what + ': STOP at once (' + (stop && stop.t - 26500) + ' ms)');
    assert.strictEqual(h.status, 'ready', c.what + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.state.sitting, null, c.what + ': sitting dropped');
    assert.ok(h.logs.some((l) => SWITCH_READY.test(l)), c.what + ': ' + h.logs.join('\n'));
    assert.deepStrictEqual(h.persists.map((p) => p.value), [h.persists[0].value, { automatic: true }], c.what + ': saved');
    const stopped = h.seat().SLV;
    assert.ok(stopped < 33000 - 20, c.what + ': stopped short: ' + stopped);
    h.at(31000, () => h.car.set({ beltDR: 0 }, h.t));
    h.at(32000, () => h.car.set({ beltDR: 1 }, h.t));
    h.run(45000);
    assert.ok(h.car.jobs.filter((j) => j.dir !== 0).every((j) => j.t < 27500), c.what + ': nothing returns after it');
    assert.strictEqual(h.seat().SLV, stopped, c.what + ': stays where it stopped');
    assert.strictEqual(h.status, 'ready', c.what);
  });
});

// --- adjusted while Out ----------------------------------------------------------------------------------------

// The seat's own switch signal held from t for ms (pairs, default fore-aft forward), with the seat driven along `axis`
// by the switch the whole time (axis null: a touch that moves nothing).
function adjust(h, t, ms, o) {
  const opts = o || {};
  const seat = opts.seat || 'driver';
  seatSignal(h, seat, opts.pairs || [[0, 1]], t, ms);
  const axis = opts.axis === undefined ? 'SLV' : opts.axis;
  if (axis) h.at(t, () => h.car.seatSwitch(axis, opts.dir || Proto.PLUS, h.t, ms, seat));
}

const ADJUSTED = /^\d+ the seat was adjusted while out: ready$/;

test('adjusted while Out: a seat switch press that moves an axis more than 10 counts from the out position makes ' +
  'the seat ready once it is let go (one position read, saved, logged); the buckle returns nothing, and the next ' +
  'switch-off exits from there, taking the new place as the sitting position', () => {
  const h = outReady();
  adjust(h, 21000, 2000);                       // ~90 counts forward
  h.run(22900);
  assert.strictEqual(h.status, 'out', 'still Out while held: ' + h.logs.join('\n'));
  assert.strictEqual(positionReads(h, 21000).length, 0, 'no read while held');
  h.run(30000);
  assert.strictEqual(positionReads(h, 21000).length, 1, 'one read after the release: ' + h.logs.join('\n'));
  assert.ok(positionReads(h, 21000)[0].t >= 23000, 'the read comes after the release');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.sitting, null);
  assert.ok(h.logs.some((l) => ADJUSTED.test(l)), h.logs.join('\n'));
  assert.deepStrictEqual(h.persists[h.persists.length - 1].value, { automatic: true }, 'saved');
  const put = h.seat();
  assert.ok(put.SLV > 32800 + 50, 'moved forward: ' + put.SLV);
  h.at(31000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(40000);
  assert.ok(h.car.jobs.every((j) => j.t < 21000), 'the buckle returns nothing: ' + JSON.stringify(h.car.jobs.slice(-3)));
  assert.strictEqual(h.status, 'ready');
  h.at(41000, () => h.car.set({ cond: READY }, h.t));
  h.at(41500, () => h.car.set({ cond: DRIVING }, h.t));
  switchOffAt(h, 43000);
  h.run(55000);
  assert.strictEqual(h.status, 'out', 'the switch-off exits: ' + h.logs.join('\n'));
  const sat = h.persists[h.persists.length - 1].value.sitting;
  assert.ok(Math.abs(sat.SLV - put.SLV) <= 2, 'the new place is the sitting position: ' + JSON.stringify(sat) + ' / ' + put.SLV);
  near(h, 'SLV', put.SLV - 200, 'out from the new place');
});

test('adjusted while Out: a touch that moves no axis more than 10 counts keeps Out (logged), and the buckle ' +
  'returns the seat to where the driver sat', () => {
  [{ what: 'a touch, nothing moved', o: { axis: null } },
    { what: 'a tap, ~5 counts', o: { pairs: [[1, 1]], axis: 'SHV' }, ms: 70 }].forEach((c) => {
    const h = outReady();
    adjust(h, 21000, c.ms || 300, c.o);
    h.run(26000);
    assert.strictEqual(positionReads(h, 21000).length, 1, c.what + ': one read: ' + h.logs.join('\n'));
    assert.strictEqual(h.status, 'out', c.what + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.state.sitting.SLV, 33000, c.what + ': sitting kept');
    assert.ok(h.logs.some((l) => /^\d+ the seat is still at its out position after the seat switch: Out kept$/.test(l)),
      c.what + ': ' + h.logs.join('\n'));
    h.at(27000, () => h.car.set({ beltDR: 1 }, h.t));
    h.run(40000);
    near(h, 'SLV', 33000, c.what + ': returned');
    assert.strictEqual(h.status, 'ready', c.what);
  });
});

test('adjusted while Out: a failed read keeps Out (logged), so the buckle returns the seat to where the driver sat', () => {
  const h = outReady();
  adjust(h, 21000, 2000);
  h.at(23000, () => { h.car.o.silentGateway = true; });
  h.at(32000, () => { h.car.o.silentGateway = false; });
  h.run(33000);
  assert.ok(positionReads(h, 21000).length >= 1, 'read: ' + h.logs.join('\n'));
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  assert.strictEqual(h.state.sitting.SLV, 33000, 'sitting kept');
  assert.ok(h.logs.some((l) => /^\d+ the position read after the seat switch failed \(.*\): Out kept$/.test(l)),
    h.logs.join('\n'));
  h.at(34000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(50000);
  near(h, 'SLV', 33000, 'returned');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
});

test('adjusted while Out: a buckle or switch-on after the release but before the read\'s answer waits for it: ' +
  'moved, ready and no return; not moved, the return starts then', () => {
  ['buckle', 'switch-on'].forEach((event) => {
    const fire = (h) => h.car.set(event === 'buckle' ? { beltDR: 1 } : { cond: READY }, h.t);
    const moved = outReady();
    adjust(moved, 21000, 2000);
    moved.at(23300, () => fire(moved));
    moved.run(23400);
    assert.ok(moved.logs.some((l) => /waits for the position read after the seat switch$/.test(l)), event + ': ' + moved.logs.join('\n'));
    moved.run(40000);
    assert.ok(moved.car.jobs.every((j) => j.t < 21000), event + ': moved: no return: ' + moved.logs.join('\n'));
    assert.strictEqual(moved.status, 'ready', event + ': moved');
    assert.ok(moved.logs.some((l) => ADJUSTED.test(l)), event + ': ' + moved.logs.join('\n'));

    const still = outReady();
    adjust(still, 21000, 300, { axis: null });
    still.at(21400, () => fire(still));
    still.run(40000);
    const read = positionReads(still, 21000)[0];
    assert.ok(read, event + ': read: ' + still.logs.join('\n'));
    const first = jobsSent(still).filter((j) => j.t >= 21000)[0];
    assert.ok(first && first.t > read.t, event + ': not moved: the return starts after the read: ' + still.logs.join('\n'));
    near(still, 'SLV', 33000, event + ': not moved: returned');
    assert.strictEqual(still.status, 'ready', event + ': not moved');
  });
});

test('adjusted while Out: a press held again before the read\'s answer restarts the wait, so the one read comes ' +
  'after the last release', () => {
  const h = outReady();
  adjust(h, 21000, 300, { axis: null });             // released at 21300
  adjust(h, 21600, 2000);                             // before the read of the first; moves ~90 counts
  h.run(30000);
  const reads = positionReads(h, 21000);
  assert.strictEqual(reads.length, 1, 'one read: ' + h.logs.join('\n'));
  assert.ok(reads[0].t >= 23600, 'after the last release: ' + reads[0].t);
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.ok(h.logs.some((l) => ADJUSTED.test(l)), h.logs.join('\n'));

  // pressed again while the read is out: its answer (taken before the new press moved the seat) is not used
  const r = outReady();
  adjust(r, 21000, 300, { axis: null });
  r.run(21300);
  let t = 21300;
  while (positionReads(r, 21000).length === 0 && t < 26000) r.run(t += 10);
  adjust(r, t + 50, 2000);
  r.run(35000);
  assert.strictEqual(positionReads(r, 21000).length, 2, 'read again after the second release: ' + r.logs.join('\n'));
  assert.strictEqual(r.status, 'ready', r.logs.join('\n'));
  assert.ok(!r.logs.some((l) => /Out kept/.test(l)), 'the first answer is not used: ' + r.logs.join('\n'));
});

test('adjusted while Out: memory 1 or 2 (a tap, the seat module then drives the seat for seconds) makes the seat ' +
  'ready once the module has finished; the buckle returns nothing', () => {
  [1, 2].forEach((button) => {
    const h = outReady();
    seatSignal(h, 'driver', [[9, button]], 21000, 200);
    h.at(22000, () => h.car.driveTo('SLV', 33300, h.t));   // the recall starts a moment after the tap
    h.run(38000);
    assert.strictEqual(positionReads(h, 21000).length, 1, 'memory ' + button + ': one read: ' + h.logs.join('\n'));
    assert.strictEqual(h.status, 'ready', 'memory ' + button + ': ' + h.logs.join('\n'));
    assert.ok(h.logs.some((l) => ADJUSTED.test(l)), 'memory ' + button + ': ' + h.logs.join('\n'));
    h.at(39000, () => h.car.set({ beltDR: 1 }, h.t));
    h.run(52000);
    assert.ok(h.car.jobs.every((j) => j.t < 21000), 'memory ' + button + ': nothing returns');
    assert.ok(Math.abs(h.seat().SLV - 33300) <= 1, 'memory ' + button + ': at the memory place: ' + h.seat().SLV);
  });
});

test('adjusted while Out, the passenger seat on its own switch: moved, ready and the buckle returns nothing; a ' +
  'touch keeps Out and the buckle returns it; the driver\'s seat is untouched', () => {
  const h = passengerOut({ driver: true, carState: { beltDR: 1 } });
  adjust(h, 12000, 2000, { seat: 'passenger' });
  h.run(20000);
  assert.strictEqual(h.pstatus, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.passenger.sitting, null);
  assert.ok(h.logs.some((l) => /^\d+ passenger: the seat was adjusted while out: ready$/.test(l)), h.logs.join('\n'));
  assert.strictEqual(h.status, 'ready', 'the driver is untouched');
  h.at(21000, () => h.car.set({ beltPS: 1 }, h.t));
  h.run(35000);
  assert.ok(h.car.jobs.filter((j) => j.seat === 'passenger').every((j) => j.t < 12000), 'nothing returns');

  // a buckle held for the read is dropped when the passenger unbuckles before the answer: no return
  const u = passengerOut();
  adjust(u, 12000, 300, { seat: 'passenger', axis: null });
  u.at(12350, () => u.car.set({ beltPS: 1 }, u.t));
  u.at(12450, () => u.car.set({ beltPS: 0 }, u.t));
  u.run(20000);
  assert.ok(u.logs.some((l) => /passenger: the passenger unbuckled: the return event held for the position read is dropped$/.test(l)),
    'unbuckled: ' + u.logs.join('\n'));
  assert.ok(u.car.jobs.filter((j) => j.seat === 'passenger').every((j) => j.t < 12000), 'unbuckled: nothing returns');
  assert.strictEqual(u.pstatus, 'out', 'unbuckled: ' + u.logs.join('\n'));

  const k = passengerOut();
  adjust(k, 12000, 300, { seat: 'passenger', axis: null });
  k.run(16000);
  assert.strictEqual(k.pstatus, 'out', k.logs.join('\n'));
  k.at(17000, () => k.car.set({ beltPS: 1 }, k.t));
  k.run(30000);
  assert.ok(Math.abs(k.seat('passenger').SLV - 33000) <= TOLERANCE, 'returned: ' + k.seat('passenger').SLV);
  assert.strictEqual(k.pstatus, 'ready', k.logs.join('\n'));
});

test('a press that stopped the exit and is held on to move the seat makes it ready once let go (the person placed ' +
  'it); a tap that only stopped the exit keeps Out', () => {
  const h = standingInP();
  switchOffAt(h, 1000);
  adjust(h, 2200, 6000, { dir: Proto.MINUS });   // during the exit, held on after its end (~5.9 s)
  h.run(15000);
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.sitting, null, 'sitting dropped');
  assert.ok(h.logs.some((l) => ADJUSTED.test(l)), h.logs.join('\n'));

  const k = standingInP();
  switchOffAt(k, 1000);
  adjust(k, 2200, 300, { axis: null });          // a tap: stops the exit, moves nothing
  k.run(12000);
  assert.strictEqual(k.status, 'out', k.logs.join('\n'));
  assert.strictEqual(k.state.sitting.SLV, 33000, 'sitting kept');
  assert.ok(!k.logs.some((l) => ADJUSTED.test(l)), k.logs.join('\n'));
});

test('adjusted while Out: a buckle held for the read survives a second touch before the read; not moved, the ' +
  'return starts after the read', () => {
  const h = outReady();
  adjust(h, 21000, 300, { axis: null });             // released at 21300
  h.at(21400, () => h.car.set({ beltDR: 1 }, h.t));  // held for the read
  adjust(h, 21600, 200, { axis: null });             // a second touch before the read
  h.run(40000);
  assert.ok(!h.logs.some((l) => /the return event held for the position read is dropped/.test(l)), h.logs.join('\n'));
  near(h, 'SLV', 33000, 'returned');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
});

// --- folds during a return -------------------------------------------------------------------------------------

test('a fold during the return: before the STOP for its target it stays Out (the return still owed, the next ' +
  'buckle returns it); after that STOP it ends as a finished return (ready)', () => {
  // before: mid-move
  const a = outReady();
  a.at(25000, () => a.car.set({ cond: READY }, a.t));
  a.at(25900, () => a.car.set({ foldDR: true }, a.t));
  a.at(28000, () => a.car.set({ foldDR: false }, a.t));
  a.run(35000);
  assert.strictEqual(a.status.split(':')[0], 'out', 'before: ' + a.logs.join('\n'));
  assert.strictEqual(a.state.sitting.SLV, 33000, 'before: sitting kept');
  a.at(36000, () => a.car.set({ beltDR: 1 }, a.t));
  a.run(50000);
  near(a, 'SLV', 33000, 'before: the next buckle returns it');
  assert.strictEqual(a.status, 'ready', 'before: ' + a.logs.join('\n'));

  // after: every axis has its STOP for reaching the target, its standstill not yet confirmed
  const b = outReady();
  b.at(25000, () => b.car.set({ cond: READY }, b.t));
  b.run(25500);
  let t = 25500;
  const stopped = () => b.state.motion && b.state.motion.phase === 'run' &&
    b.state.motion.order.every((x) => ['stopping', 'confirm'].indexOf(b.state.motion.axes[x].st) >= 0);
  while (!stopped() && t < 35000) b.run(t += 10);
  assert.ok(stopped(), 'the STOP went out: ' + b.logs.join('\n'));
  b.car.set({ foldDR: true }, b.t);
  b.run(40000);
  assert.strictEqual(b.status, 'ready', 'after: ' + b.logs.join('\n'));
  assert.strictEqual(b.state.sitting, null, 'after: sitting dropped');
  assert.ok(b.logs.some((l) => /^\d+ the backrest folded after the return reached its target: returned$/.test(l)),
    'after: ' + b.logs.join('\n'));
  assert.deepStrictEqual(b.persists[b.persists.length - 1].value, { automatic: true }, 'after: saved');

  // after the motors were confirmed stopped, while the session closes: a finished return, logged as the fold
  const c = outReady();
  c.at(25000, () => c.car.set({ cond: READY }, c.t));
  c.run(25500);
  t = 25500;
  const closing = () => c.state.motion && ['settle', 'final', 'close'].indexOf(c.state.motion.phase) >= 0;
  while (!closing() && t < 35000) c.run(t += 10);
  assert.ok(closing(), 'the motors stopped: ' + c.logs.join('\n'));
  c.car.set({ foldDR: true }, c.t);
  c.run(40000);
  assert.strictEqual(c.status, 'ready', 'closing: ' + c.logs.join('\n'));
  assert.ok(c.logs.some((l) => /^\d+ returned: the backrest folded after the motors stopped$/.test(l)),
    'closing: ' + c.logs.join('\n'));
});

test('a fold during the return after the STOP for a rearward hold (not standing) is no finished return: Out', () => {
  // the seat moved forward while out (no switch signal heard), so the return drives rearward, held while rolling
  const h = outReady();
  h.at(15000, () => h.car.seatSwitch('SLV', 1, h.t, 9000));
  h.at(27000, () => h.car.set({ cond: READY }, h.t));      // the module still for 2 s: the return starts at once
  h.at(28000, () => h.car.set({ gear: D, speedKmh: 8 }, h.t));
  h.run(28000);
  let t = 28000;
  while (h.state.motion && !h.state.motion.axes.SLV.held && t < 34000) h.run(t += 10);
  assert.ok(h.state.motion && h.state.motion.axes.SLV.held, 'held: ' + h.logs.join('\n'));
  h.car.set({ foldDR: true }, h.t);
  h.run(40000);
  assert.strictEqual(h.status.split(':')[0], 'out', h.logs.join('\n'));
  assert.strictEqual(h.state.sitting.SLV, 33000, 'sitting kept');
});

test('fold while Out (Comfort\'s bug 019) does not cancel the return: the seat drives forward and back by itself, ' +
  'or (visit 3) to where the driver sat with the height still out; the buckle brings every axis back', () => {
  const exit = { exitMode: 'fixed', exitPosition: { SLV: 32800, SHV: 32900 } };
  ['forward and back', 'to the sitting position'].forEach((kind) => {
    const h = outReady({ settings: exit });
    h.run(14000);
    const out = h.seat();
    assert.ok(Math.abs(out.SLV - 32800) <= TOLERANCE && Math.abs(out.SHV - 32900) <= TOLERANCE, 'out: ' + JSON.stringify(out));
    h.at(14000, () => {
      if (kind === 'to the sitting position') { h.car.driveTo('SLV', 33000, h.t); return; }
      const end = h.car.driveTo('SLV', 37000, h.t);
      h.at(end + 3000, () => h.car.driveTo('SLV', out.SLV, h.t));
    });
    h.at(25000 + 200000, () => h.car.set({ beltDR: 1 }, h.t));
    h.run(25000 + 200000 - 1);
    assert.ok(h.car.jobs.every((j) => j.t < 14000), kind + ': the fold moves nothing of ours');
    h.run(25000 + 220000);
    const back = h.seat();
    assert.ok(Math.abs(back.SLV - 33000) <= TOLERANCE && Math.abs(back.SHV - 32700) <= TOLERANCE,
      kind + ': back where the driver sat: ' + JSON.stringify(back));
    assert.strictEqual(h.status, 'ready', kind);
  });
});

// The motor jobs the core sent (not STOPs): { t, axis, dir }.
function jobsSent(h) {
  return h.sent.map((x) => {
    const w = x.line.split(/\s+/);
    if (w[0] !== 'call') return null;
    const b = Proto.bytes(w[6]);
    return b[2] === 0x2e && b[13] !== 0 ? { t: x.t, axis: ['SLV', 'SHV', 'LNV', 'SNV'][b[12]], dir: b[13] } : null;
  }).filter(Boolean);
}

test('return while driving: a forward return carries on while the car pulls away and finishes', () => {
  const h = outReady();
  h.at(25000, () => h.car.set({ cond: READY }, h.t));
  h.at(25600, () => h.car.set({ gear: D }, h.t));
  h.at(25900, () => h.car.set({ speedKmh: 8 }, h.t));
  h.run(40000);
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned to 33000 while driving: ' + h.seat().SLV);
  assert.strictEqual(h.status, 'ready');
});

test('return while driving never moves rearward; what is left runs at the next standstill', () => {
  const h = outReady();
  h.at(15000, () => h.car.seatSwitch('SLV', 1, h.t, 9000));                 // while out: forward of where they sat
  h.at(25000, () => h.car.set({ cond: READY }, h.t));                       // the return: rearward to 33000
  h.at(25300, () => h.car.set({ gear: D }, h.t));
  h.at(25600, () => h.car.set({ speedKmh: 8 }, h.t));
  h.at(40000, () => h.car.set({ speedKmh: 0 }, h.t));                       // a stop in D: not standing
  h.at(45000, () => h.car.set({ speedKmh: 30 }, h.t));
  h.at(60000, () => h.car.set({ speedKmh: 0 }, h.t));
  h.at(61000, () => h.car.set({ gear: P }, h.t));                           // parked: standing
  h.run(24000);
  assert.ok(h.seat().SLV > 33200, 'forward of the sitting position: ' + h.seat().SLV);
  h.run(60999);
  const rearward = jobsSent(h).filter((j) => j.axis === 'SLV' && j.dir === 2);
  assert.ok(rearward.every((j) => j.t < 25300), 'no rearward job while not standing: ' + JSON.stringify(rearward));
  assert.strictEqual(h.status, 'out: returns at the next standstill', 'the app is told');
  assert.ok(h.seat().SLV > 33100, 'still forward: ' + h.seat().SLV);
  h.run(75000);
  assert.ok(jobsSent(h).some((j) => j.t >= 61000 && j.t < 62000), 'the rest runs at the standstill');
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned to 33000: ' + h.seat().SLV);
  assert.strictEqual(h.status, 'ready');
  assertMotorsStopped(h);
});

test('Fault: the module never answers: the exit is tried three times, then Fault with its reason; no automatic ' +
  'move until the next switch-on, which clears it', () => {
  const h = standingInPBuckled({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0 }, silentGateway: true } });
  switchOffAt(h, 1000);
  h.run(20000);
  assert.deepStrictEqual(h.statuses, ['starting', 'ready', 'exiting', 'fault']);
  assert.ok(/^fault: .*session/.test(h.status), 'the reason: ' + h.status);
  assert.strictEqual(tries(h).length, 3, 'three tries: ' + tries(h));
  assert.deepStrictEqual(h.persists, [], 'nothing moved: nothing to keep');
  // in Fault: a working module, the driver gets out and back in, buckles, switches off: nothing moves
  h.at(21000, () => { h.car.o.silentGateway = false; });
  h.at(22000, () => h.car.set({ beltDR: 0, doorDR: 1 }, h.t));
  h.at(24000, () => h.car.set({ doorDR: 0 }, h.t));
  h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(30000);
  assert.deepStrictEqual(h.car.jobs, [], 'no move while Fault');
  assert.ok(/^fault/.test(h.status));
  // the next switch-on clears it; the next switch-off exits again
  h.at(31000, () => h.car.set({ cond: READY }, h.t));
  h.at(31500, () => h.car.set({ cond: DRIVING }, h.t));
  h.run(33000);
  assert.strictEqual(h.status, 'ready');
  switchOffAt(h, 34000);
  h.run(45000);
  assert.strictEqual(h.status, 'out');
  assert.ok(Math.abs(h.seat().SLV - 32800) <= TOLERANCE, 'out: ' + h.seat().SLV);
  assert.strictEqual(h.wakeAt, null, 'nothing left waiting');
});

test('Fault: a stalled height motor (not an end stop): three tries, Fault; the seat is not driven again', () => {
  const h = standingInP({ settings: { exitMode: 'fixed', exitPosition: { SLV: 33000, SHV: 32400 } },
    car: { car: { cond: DRIVING, gear: P, speedKmh: 0 }, rates: { SHV: [0, 0] } } });
  switchOffAt(h, 1000);
  h.run(30000);
  assert.ok(/^fault: .*stalled: SHV/.test(h.status), h.status);
  assert.strictEqual(tries(h).length, 3, 'three tries: ' + tries(h));
  assertMotorsStopped(h);
});

test('Fault: a failed return keeps the sitting position; three in a row, Fault; the switch-on clears it to Out ' +
  '(that switch-on returns nothing); the next buckle returns the seat', () => {
  const h = outReady();
  h.at(21000, () => { h.car.o.silentGateway = true; });
  h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(40000);
  assert.ok(/^fault/.test(h.status), h.status);
  h.at(41000, () => { h.car.o.silentGateway = false; });
  h.at(42000, () => h.car.set({ cond: READY }, h.t));
  h.run(46000);
  assert.strictEqual(h.status, 'out: buckle again');
  assert.ok(h.car.jobs.every((j) => j.t < 9000), 'nothing moved since the exit');
  h.at(47000, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(48000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(60000);
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned: ' + h.seat().SLV);
  assert.strictEqual(h.status, 'ready');
});

test('Fault: two failed tries and then a good one is no Fault; the count starts over', () => {
  const h = standingInP({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0 }, silentGateway: true } });
  switchOffAt(h, 1000);
  h.at(6500, () => { h.car.o.silentGateway = false; });      // during the second try (its request lost)
  h.run(20000);
  assert.strictEqual(h.status, 'out');
  assert.ok(Math.abs(h.seat().SLV - 32800) <= TOLERANCE, 'out: ' + h.seat().SLV);
});

// A stop request that arrives while a failed move is still ending (its STOPs and the session's close unanswered, the
// seat module silent) wins over the try again.
test('a failing return (the seat module silent mid-move): the driver\'s door opening while it ends stops it; it is ' +
  'not tried again with the door open (Out until the next return event)', () => {
  const h = outReady();
  h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
  h.at(25600, () => { h.car.o.silentGateway = true; });     // the request in flight is lost: it fails ~3 s later
  h.at(31000, () => h.car.set({ doorDR: 1 }, h.t));
  h.at(45000, () => { h.car.o.silentGateway = false; });
  h.run(60000);
  assert.deepStrictEqual(tries(h).filter((t) => t > 31000), [], 'no try after the door opened: ' + tries(h));
  assert.strictEqual(h.status, 'out');
  assert.strictEqual(h.state.sitting.SLV, 33000, 'the sitting position is kept');
});

test('a failing exit (the seat module silent mid-move): a switch-on, or the rear-left belt buckling, while it ends ' +
  'stops it; it is not tried again (Out, the sitting position kept)', () => {
  [{ what: 'switch-on', set: { cond: READY }, status: 'out' },
    { what: 'rear-left buckle', set: { beltRL: 1 }, status: 'out: rear passenger' }].forEach((c) => {
    const h = standingInP();
    switchOffAt(h, 1000);
    h.at(2000, () => { h.car.o.silentGateway = true; });
    h.at(6000, () => h.car.set(c.set, h.t));
    h.at(30000, () => { h.car.o.silentGateway = false; });
    h.run(45000);
    assert.deepStrictEqual(tries(h).filter((t) => t > 6000), [], c.what + ': no try after it: ' + tries(h));
    assert.strictEqual(h.status, c.status, c.what);
    assert.strictEqual(h.persists[h.persists.length - 1].value.sitting.SLV, 33000, c.what + ': the sitting position kept');
  });
});

test('with one seat on, a move whose overall deadline passes while its session\'s close is still answered "response ' +
  'pending" sends its try again only once that close has run out, never beside it; the next try then works', () => {
  const CLOSE = 'f26d10000001000000010100';
  const OPEN = 'f26d10000001000000010300';
  const gw = (h) => h.sent.filter((x) => / 0xf8a6 /.test(x.line)).map((x) => ({ t: x.t, hex: x.line.split(/\s+/)[6] }));
  const plain = standingInP();
  switchOffAt(plain, 1000);
  plain.run(20000);
  const closeAt = gw(plain).filter((c) => c.hex === CLOSE)[0].t;
  // the same exit, the module answering only "pending" from its close on for 30 s
  const h = standingInP();
  switchOffAt(h, 1000);
  h.at(closeAt - 20, () => { h.car.o.pendingEveryMs = 4000; });
  h.at(closeAt + 30000, () => { h.car.o.pendingEveryMs = 0; });
  h.run(80000);
  const exp = h.logs.filter((l) => /the move's deadline \(close\)/.test(l))[0];
  assert.ok(exp, 'the move ran out of time while closing: ' + h.logs.slice(-5).join(' | '));
  const expiredAt = +exp.split(' ')[0];
  const lastPending = closeAt + h.car.o.udsMs + Math.floor((expiredAt - closeAt - h.car.o.udsMs) / 4000) * 4000;
  const reopen = gw(h).filter((c) => c.hex === OPEN && c.t >= expiredAt)[0];
  assert.ok(reopen, 'tried again');
  // the close stays in the gateway up to 5 s after its last "pending" (the link's pending wait)
  assert.ok(reopen.t >= lastPending + 5000, 'the try again at ' + reopen.t + ', the close last answered pending at ' +
    lastPending + ', the move expired at ' + expiredAt);
  assert.strictEqual(h.status, 'out', h.logs.slice(-3).join(' | '));
});

// Each move, from opening the extended session to the answer to closing it: [from, to] (the close's answer comes a
// round trip after the request; to: Infinity while it is still open).
function moveSpans(h) {
  const spans = [];
  h.sent.forEach((x) => {
    if (/ f26d10000001000000010300( |$)/.test(x.line)) spans.push([x.t, Infinity]);
    else if (/ f26d10000001000000010100( |$)/.test(x.line) && spans.length) spans[spans.length - 1][1] = x.t;
  });
  return spans;
}

test('a failed return tried again writes the new out position only once no move runs, never as the try again ' +
  'starts', () => {
  const h = outReady();
  h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
  h.at(25600, () => { h.car.o.silentGateway = true; });
  h.at(33000, () => { h.car.o.silentGateway = false; });
  h.run(60000);
  assert.ok(tries(h).filter((t) => t > 25000).length >= 1, 'tried again: ' + tries(h));
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned: ' + h.seat().SLV);
  const spans = moveSpans(h);
  h.persists.forEach((p) => {
    spans.forEach((s) => assert.ok(p.t < s[0] || p.t > s[1], 'a write at ' + p.t + ' during the move ' + s.join('-')));
  });
  assert.strictEqual(h.status, 'ready');
});

test('every move has an overall deadline across all its phases: a seat module that answers only "response pending" ' +
  '(NRC 0x78, again and again) ends each try; three, then Fault', () => {
  const h = standingInP({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0 }, pendingEveryMs: 4000 } });
  switchOffAt(h, 1000);
  h.run(80000);
  assert.strictEqual(tries(h).length, 3, 'three tries: ' + tries(h));
  assert.ok(/^fault/.test(h.status), h.status);
  assert.strictEqual(h.state.motion, null, 'no move left running');
});

test('a return that must go rearward waits while the rear-left belt is buckled ("Disabled with rear passengers" ' +
  'on), and finishes once it is unbuckled', () => {
  const h = outReady();
  h.at(13000, () => h.car.seatSwitch('SLV', 1, h.t, 8000));                 // while out: forward of where they sat
  h.at(22000, () => h.car.set({ beltRL: 1 }, h.t));
  h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
  h.at(35000, () => h.car.set({ beltRL: 0 }, h.t));
  h.run(34999);
  assert.ok(jobsSent(h).every((j) => j.t < 22000 || !(j.axis === 'SLV' && j.dir === 2)), 'no rearward job');
  assert.strictEqual(h.status.split(':')[0], 'out');
  h.run(50000);
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned to 33000: ' + h.seat().SLV);
  assert.strictEqual(h.status, 'ready');
});

test('the rear-left belt buckling during a rearward return stops the seat at once (an urgent STOP, after the ' +
  'answer in flight); the sitting position is kept and the rest runs once it is unbuckled', () => {
  const h = outReady();
  h.at(13000, () => h.car.seatSwitch('SLV', 1, h.t, 8000));                 // while out: forward of where they sat
  h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));                          // the return: rearward
  h.at(27000, () => h.car.set({ beltRL: 1 }, h.t));
  h.at(40000, () => h.car.set({ beltRL: 0 }, h.t));
  h.run(26900);
  assert.ok(h.car.motorsAt(h.t).indexOf('SLV') >= 0, 'returning rearward when the rear belt buckles');
  h.run(39000);
  const stop = h.sent.filter((x) => x.t >= 27000 && / urgent$/.test(x.line))[0];
  assert.ok(stop && stop.t - 27000 <= 300, 'an urgent STOP within a round trip (' + (stop && stop.t - 27000) + ' ms)');
  const carStop = stopAfter(h, 27000);
  assert.ok(carStop && carStop.t - 27000 <= 400, 'the module got the STOP within a round trip (' +
    (carStop && carStop.t - 27000) + ' ms)');
  assert.ok(jobsSent(h).every((j) => j.t <= stop.t || !(j.axis === 'SLV' && j.dir === 2)), 'no rearward job after it');
  assert.deepStrictEqual(h.car.motorsAt(h.t), []);
  assert.ok(h.seat().SLV > 33000 + 20, 'stopped short of the sitting position: ' + h.seat().SLV);
  assert.strictEqual(h.status.split(':')[0], 'out');
  assert.strictEqual(h.state.sitting.SLV, 33000, 'the sitting position is kept');
  h.run(55000);
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned to 33000: ' + h.seat().SLV);
  assert.strictEqual(h.status, 'ready');
});

test('no fixed wait after the start (seat-comfort issue 03): the return\'s first motor job goes within 0.8 s of the ' +
  'switch-on or the buckle', () => {
  [(h) => h.car.set({ cond: READY }, h.t), (h) => h.car.set({ beltDR: 1 }, h.t)].forEach((fn, i) => {
    const h = outReady();
    h.at(25000, fn);
    h.run(40000);
    const first = jobsSent(h).filter((j) => j.t >= 25000)[0];
    assert.ok(first && first.t - 25000 < 800, ['switch-on', 'buckle'][i] + ': ' + (first && first.t - 25000) + ' ms');
  });
});

// --- the state machine table, every state x event ---------------------------------------------------------------
// Each state is set up in the simulated car and reached by the core through its own inputs; each event happens at
// t0; 60 s later (a failing move takes its time: every request waits 3 s for its answer) the app's status and the
// seat's fore-aft are checked. Seat: 'sat' (where the driver sat, 33000), 'out' (200 back), 'between' (stopped part
// way), 'any' (a failing module: the motor may run on until its own 3 s stop). A cell 'n/a' can't happen in that
// state (the reason given), Comfort's easy exit among them.
const SAT = 33000;
const STATES = {
  Disabled: { on: true, make: () => standingInPBuckled({ settings: { enabled: false } }), t0: 3000 },
  Idle: { on: true, make: () => standingInPBuckled(), t0: 3000 },
  Exiting: { on: false, make: () => { const h = standingInPBuckled(); switchOffAt(h, 1000); return h; }, t0: 2200 },
  Out: { on: false, make: () => outReady(), t0: 21000 },
  Returning: { on: false, make: () => { const h = outReady(); h.at(25000, () => h.car.set({ beltDR: 1 }, h.t)); return h; },
    t0: 26500 },
  Fault: { on: false, t0: 13000, make: () => {
    const h = standingInPBuckled({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0 }, silentGateway: true } });
    switchOffAt(h, 1000);
    h.at(12500, () => { h.car.o.silentGateway = false; });
    return h;
  } },
};
const EVENTS = {
  'easy exit off': (h) => h.settings({ enabled: false }),
  'master off': (h) => h.master(false),
  'master off and on again': (h) => { h.master(false); h.at(h.t + 3000, () => h.master(true)); },
  'Comfort\'s easy exit on': (h) => h.comfort(true),
  'Comfort\'s easy exit on and off again': (h) => { h.comfort(true); h.at(h.t + 3000, () => h.comfort(false)); },
  'easy exit off and on again': (h) => { h.settings({ enabled: false }); h.at(h.t + 3000, () => h.settings({ enabled: true })); },
  'switched off, standing': (h) => switchOffAt(h, h.t),
  'switched off, rolling': (h) => { h.car.set({ speedKmh: 3 }, h.t); switchOffAt(h, h.t + 100); },
  'switched on': (h) => h.car.set({ cond: READY }, h.t),
  'switched on, remote start': (h) => { h.car.set({ remoteStart: true }, h.t); h.at(h.t + 500, () => h.car.set({ cond: READY }, h.t)); },
  'driver buckles, door shut': (h) => { h.car.set({ beltDR: 0 }, h.t); h.at(h.t + 300, () => h.car.set({ beltDR: 1 }, h.t)); },
  'driver buckles, door open': (h) => { h.car.set({ beltDR: 0, doorDR: 1 }, h.t); h.at(h.t + 300, () => h.car.set({ beltDR: 1 }, h.t)); },
  'door opens': (h) => h.car.set({ doorDR: 1 }, h.t),
  'not standing (out of P)': (h) => h.car.set({ gear: D }, h.t),
  'seat switch (height)': (h) => h.car.seatSwitch('SHV', 1, h.t, 800),
  'rear-left belt buckled': (h) => h.car.set({ beltRL: 1 }, h.t),
  'moves fail (the module stops answering)': (h) => { h.car.o.silentGateway = true; },
};
const CAR_OFF = 'n/a: the car is already off';
const CAR_ON = 'n/a: the car is already on';
// [status after, seat after]
const TABLE = {
  Disabled: {
    'master off and on again': ['off', 'sat'], 'Comfort\'s easy exit on': ['comfort', 'sat'],
    'Comfort\'s easy exit on and off again': ['off', 'sat'],
    'easy exit off': ['off', 'sat'], 'master off': ['off', 'sat'], 'easy exit off and on again': ['ready', 'sat'],
    'switched off, standing': ['off', 'sat'], 'switched off, rolling': ['off', 'sat'], 'switched on': CAR_ON,
    'switched on, remote start': CAR_ON, 'driver buckles, door shut': ['off', 'sat'], 'driver buckles, door open': ['off', 'sat'],
    'door opens': ['off', 'sat'], 'not standing (out of P)': ['off', 'sat'], 'seat switch (height)': ['off', 'sat'],
    'rear-left belt buckled': ['off', 'sat'], 'moves fail (the module stops answering)': ['off', 'sat'],
  },
  Idle: {
    'master off and on again': ['ready', 'sat'], 'Comfort\'s easy exit on': ['comfort', 'sat'],
    'Comfort\'s easy exit on and off again': ['ready', 'sat'],
    'easy exit off': ['off', 'sat'], 'master off': ['master-off', 'sat'], 'easy exit off and on again': ['ready', 'sat'],
    'switched off, standing': ['out', 'out'], 'switched off, rolling': ['ready', 'sat'], 'switched on': CAR_ON,
    'switched on, remote start': CAR_ON, 'driver buckles, door shut': ['ready', 'sat'],
    'driver buckles, door open': ['ready', 'sat'], 'door opens': ['ready', 'sat'], 'not standing (out of P)': ['ready', 'sat'],
    'seat switch (height)': ['ready', 'sat'], 'rear-left belt buckled': ['ready', 'sat'],
    'moves fail (the module stops answering)': ['ready', 'sat'],
  },
  Exiting: {
    'master off and on again': ['out', 'between'], 'Comfort\'s easy exit on': ['comfort', 'between'],
    'Comfort\'s easy exit on and off again': ['out', 'between'],
    'easy exit off': ['off', 'between'], 'master off': ['master-off', 'between'],
    'easy exit off and on again': ['out', 'between'], 'switched off, standing': CAR_OFF, 'switched off, rolling': CAR_OFF,
    'switched on': ['out', 'between'], 'switched on, remote start': ['out', 'between'],
    'driver buckles, door shut': ['out', 'out'], 'driver buckles, door open': ['out', 'out'], 'door opens': ['out', 'out'],
    'not standing (out of P)': ['out', 'between'], 'seat switch (height)': ['out', 'between'],
    'rear-left belt buckled': ['out: rear passenger', 'between'],
    'moves fail (the module stops answering)': ['fault', 'any'],
  },
  Out: {
    'master off and on again': ['out', 'out'], 'Comfort\'s easy exit on': ['comfort', 'out'],
    'Comfort\'s easy exit on and off again': ['out', 'out'],
    'easy exit off': ['off', 'out'], 'master off': ['master-off', 'out'], 'easy exit off and on again': ['out', 'out'],
    'switched off, standing': CAR_OFF, 'switched off, rolling': CAR_OFF, 'switched on': ['ready', 'sat'],
    'switched on, remote start': ['ready', 'sat'], 'driver buckles, door shut': ['ready', 'sat'],
    'driver buckles, door open': ['out', 'out'], 'door opens': ['out', 'out'], 'not standing (out of P)': ['out', 'out'],
    'seat switch (height)': ['out', 'out'], 'rear-left belt buckled': ['out', 'out'],
    'moves fail (the module stops answering)': ['out', 'out'],
  },
  Returning: {
    'master off and on again': ['out', 'between'], 'Comfort\'s easy exit on': ['comfort', 'between'],
    'Comfort\'s easy exit on and off again': ['out', 'between'],
    'easy exit off': ['off', 'between'], 'master off': ['master-off', 'between'],
    'easy exit off and on again': ['out', 'between'], 'switched off, standing': CAR_OFF, 'switched off, rolling': CAR_OFF,
    'switched on': ['ready', 'sat'], 'switched on, remote start': ['ready', 'sat'],
    'driver buckles, door shut': ['ready', 'sat'], 'driver buckles, door open': ['out', 'between'],
    'door opens': ['out', 'between'], 'not standing (out of P)': ['ready', 'sat'],
    'seat switch (height)': ['ready', 'between'], 'rear-left belt buckled': ['ready', 'sat'],
    'moves fail (the module stops answering)': ['fault', 'any'],
  },
  Fault: {
    'master off and on again': ['ready', 'sat'], 'Comfort\'s easy exit on': ['comfort', 'sat'],
    'Comfort\'s easy exit on and off again': ['ready', 'sat'],
    'easy exit off': ['off', 'sat'], 'master off': ['master-off', 'sat'], 'easy exit off and on again': ['ready', 'sat'],
    'switched off, standing': CAR_OFF, 'switched off, rolling': CAR_OFF, 'switched on': ['ready', 'sat'],
    'switched on, remote start': ['ready', 'sat'], 'driver buckles, door shut': ['fault', 'sat'],
    'driver buckles, door open': ['fault', 'sat'], 'door opens': ['fault', 'sat'], 'not standing (out of P)': ['fault', 'sat'],
    'seat switch (height)': ['fault', 'sat'], 'rear-left belt buckled': ['fault', 'sat'],
    'moves fail (the module stops answering)': ['fault', 'sat'],
  },
};

test('Disabled and back before the STOP is answered (master off and on, Comfort\'s on and off, 50 ms apart): the ' +
  'exit stops, and easy exit is out with the sitting position kept; the next buckle returns the seat', () => {
  [(h) => { h.master(false); h.at(h.t + 50, () => h.master(true)); },
    (h) => { h.comfort(true); h.at(h.t + 50, () => h.comfort(false)); }].forEach((flip, i) => {
    const h = standingInPBuckled();
    switchOffAt(h, 1000);
    h.at(2200, () => flip(h));
    h.run(8000);
    assert.strictEqual(h.status, 'out', 'case ' + i + ': ' + h.statuses.join(' '));
    const between = h.seat().SLV;
    assert.ok(between < SAT - 5 && between > SAT - 195, 'case ' + i + ': stopped part way (' + between + ')');
    assert.strictEqual(h.state.sitting.SLV, SAT, 'case ' + i + ': the sitting position kept');
    assertMotorsStopped(h);
    h.at(9000, () => h.car.set({ beltDR: 0 }, h.t));
    h.at(9500, () => h.car.set({ beltDR: 1 }, h.t));
    h.run(20000);
    assert.ok(Math.abs(h.seat().SLV - SAT) <= TOLERANCE, 'case ' + i + ': returned (' + h.seat().SLV + ')');
  });
});

test('the state machine table: every state x event has its outcome', () => {
  const wrong = [];
  Object.keys(STATES).forEach((state) => {
    assert.deepStrictEqual(Object.keys(TABLE[state]).sort(), Object.keys(EVENTS).sort(), state + ': every event');
    Object.keys(EVENTS).forEach((event) => {
      const want = TABLE[state][event];
      if (typeof want === 'string') return;
      const st = STATES[state];
      const h = st.make();
      h.run(st.t0);
      const reached = h.status.split(':')[0];
      const expect = { Disabled: 'off', Idle: 'ready', Exiting: 'exiting', Out: 'out', Returning: 'returning', Fault: 'fault' }[state];
      assert.strictEqual(reached, expect, state + ': set up (' + h.status + ')');
      EVENTS[event](h);
      h.run(st.t0 + 60000);
      const slv = h.seat().SLV;
      const seat = Math.abs(slv - SAT) <= TOLERANCE ? 'sat' : Math.abs(slv - (SAT - 200)) <= TOLERANCE ? 'out' : 'between';
      const status = want[0].indexOf(':') >= 0 ? h.status : h.status.split(':')[0];
      if (status !== want[0] || (seat !== want[1] && want[1] !== 'any')) {
        wrong.push(state + ' x ' + event + ': ' + h.status + ', seat ' + seat + ' (' + slv + '); want ' + want.join(', '));
      }
      if (h.car.motorsAt(h.t + 3500).length) wrong.push(state + ' x ' + event + ': a motor runs on');
    });
  });
  assert.ok(!wrong.length, wrong.join("\n     "));
});

// --- the return -------------------------------------------------------------------------------------------------

// The driver switches off in P (the seat goes out), gets out (door open, belt off), back in (door shut).
function outAndBackIn(h, opts) {
  const o = opts || {};
  switchOffAt(h, 1000);
  h.at(9000, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(10000, () => h.car.set({ doorDR: 1 }, h.t));
  if (o.shut !== false) h.at(20000, () => h.car.set({ doorDR: 0 }, h.t));
}

function standingInPBuckled(opts) {
  return new Harness(Object.assign({ core: AUTOMATIC, car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0 } } }, opts));
}

test('return: buckled after the exit with the door shut, the seat returns to where the driver sat; the app sees returning', () => {
  const h = standingInPBuckled();
  h.run(500);
  const sat = h.seat();
  outAndBackIn(h);
  h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(24000);
  assert.ok(Math.abs(h.seat().SLV - (sat.SLV - 200)) <= TOLERANCE, 'out before the buckle: ' + h.seat().SLV);
  h.run(40000);
  assert.ok(Math.abs(h.seat().SLV - sat.SLV) <= TOLERANCE, 'fore-aft ' + sat.SLV + ' -> ' + h.seat().SLV);
  assert.deepStrictEqual(h.statuses, ['starting', 'ready', 'exiting', 'out', 'returning', 'ready']);
  const ret = h.car.jobs.filter((j) => j.t >= 25000);
  assert.ok(ret.length && ret[0].t - 25000 < 800, 'the return starts at once');
  assertMotorsStopped(h);
});

test('return: easy exit switched off during the return stops the seat and keeps the original sitting position', () => {
  const h = standingInPBuckled();
  h.run(500);
  const sat = h.seat();
  outAndBackIn(h);
  h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
  h.at(26200, () => h.settings({ enabled: false }));
  h.at(28000, () => h.settings({ enabled: true }));
  h.at(30000, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(31000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(29000);
  assert.strictEqual(h.status, 'out', 'out again after switching back on');
  assert.ok(sat.SLV - h.seat().SLV > 15, 'stopped short of the sitting position: ' + h.seat().SLV);
  h.run(45000);
  assert.ok(Math.abs(h.seat().SLV - sat.SLV) <= TOLERANCE, 'the next buckle returns to ' + sat.SLV + ': ' + h.seat().SLV);
  assertMotorsStopped(h);
});

test('return: still buckled from before the switch-off, nothing returns (the return needs a new event after the exit)', () => {
  const h = standingInPBuckled();
  switchOffAt(h, 1000);
  h.at(1500, () => h.car.set({ beltDR: 0 }, h.t));      // unbuckled and buckled again while the seat moves out
  h.at(2500, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(60000);
  assert.deepStrictEqual(h.statuses.slice(-1), ['out']);
  assert.ok(h.car.jobs.every((j) => j.t < 9000), 'nothing moves after the exit');
});

test('return: switched on with the door shut, the seat returns, buckled or not', () => {
  const h = standingInPBuckled();
  h.run(500);
  const sat = h.seat();
  outAndBackIn(h);
  h.at(25000, () => h.car.set({ cond: READY }, h.t));
  h.at(25500, () => h.car.set({ cond: DRIVING }, h.t));
  h.run(40000);
  assert.ok(Math.abs(h.seat().SLV - sat.SLV) <= TOLERANCE, 'fore-aft ' + sat.SLV + ' -> ' + h.seat().SLV);
  assert.deepStrictEqual(h.statuses.slice(-3), ['out', 'returning', 'ready']);
  assert.ok(h.car.jobs.filter((j) => j.t >= 25000)[0].t - 25000 < 800, 'at once');
});

// --- the exit on unbuckling with the door open, in P ----------------------------------------------------------------

// The exit starts in the very step in which unbuckled, the door open, P and the car on hold together (formedAt), and the
// first motor job comes within a job's round trips of that, never before it.
function assertExitAt(h, formedAt, what) {
  assert.ok(h.logs.indexOf(formedAt + ' unbuckled with the door open in P: exit') >= 0,
    what + ': the exit as soon as all hold (' + formedAt + '):\n' + h.logs.join('\n'));
  const first = firstJobAfter(h, 0);
  assert.ok(first && first.t >= formedAt && first.t < formedAt + 800,
    what + ': the motor right after ' + formedAt + ': ' + JSON.stringify(first) + '\n' + h.logs.join('\n'));
  assert.ok(Math.abs(h.seat().SLV - (SAT - 200)) <= TOLERANCE, what + ': out: ' + h.seat().SLV);
  assert.strictEqual(h.status, 'out', what);
  assertMotorsStopped(h);
}

test('unbuckled with the door open, the car on and in P: the seat moves out at once, whichever of the belt, the ' +
  'door, P, standing still or the car coming on is last; the log names the trigger', () => {
  const on = { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0 };
  const cases = [
    ['unbuckled, then the door', on, { beltDR: 0 }, { doorDR: 1 }],
    ['the door, then unbuckled', on, { doorDR: 1 }, { beltDR: 0 }],
    ['both, then P', Object.assign({}, on, { gear: D }), { beltDR: 0, doorDR: 1 }, { gear: P }],
    ['both while rolling in P, then still', Object.assign({}, on, { speedKmh: 3 }), { beltDR: 0, doorDR: 1 }, { speedKmh: 0 }],
    ['both, then switched on', Object.assign({}, on, { cond: RESIDING }), { beltDR: 0, doorDR: 1 }, { cond: READY }],
    ['ready to drive', Object.assign({}, on, { cond: READY }), { beltDR: 0 }, { doorDR: 1 }],
  ];
  cases.forEach((c) => {
    const h = new Harness({ core: AUTOMATIC, car: { car: c[1] } });
    h.at(2000, () => h.car.set(c[2], h.t));
    h.at(5000, () => h.car.set(c[3], h.t));
    h.run(15000);
    assertExitAt(h, 5000, c[0]);
    assert.strictEqual(h.logs.filter((l) => /unbuckled with the door open/.test(l)).length, 1, c[0] + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.persists.length, 1, c[0] + ': persisted once');
    assert.strictEqual(h.persists[0].value.sitting.SLV, SAT, c[0] + ': the sitting position');
  });
});

test('a quick reach out, unbuckled with the door open for under 1 s: the seat moves out and the door shutting leaves it ' +
  'moving; the door opened again, during the move or once it is out, moves nothing more', () => {
  [100, 600, 900].forEach((ms) => {   // 0.9 s: as measured on the car
    [3500, 12000].forEach((again) => {
      const h = standingInPBuckled();
      h.at(2000, () => h.car.set({ beltDR: 0, doorDR: 1 }, h.t));
      h.at(2000 + ms, () => h.car.set({ doorDR: 0 }, h.t));
      h.at(again, () => h.car.set({ doorDR: 1 }, h.t));
      h.run(25000);
      const what = ms + ' ms, open again at ' + again;
      assertExitAt(h, 2000, what);
      assert.strictEqual(h.logs.filter((l) => /: exit$/.test(l)).length, 1, what + ': ' + h.logs.join('\n'));
    });
  });
});

test('unbuckled with the door open while the gear is silent: no exit on a P gone stale; heard again, the seat moves out ' +
  'at once', () => {
  const h = standingInPBuckled();
  h.run(1900);
  h.car.quiet(['gear'], true);
  h.at(h.state.car.gearAt + 2100, () => h.car.set({ beltDR: 0, doorDR: 1 }, h.t));
  h.run(10000);
  assert.deepStrictEqual(h.car.jobs, [], h.logs.join('\n'));
  assert.ok(!h.logs.some((l) => /unbuckled with the door open/.test(l)), h.logs.join('\n'));
  h.car.quiet(['gear'], false);
  let heardAt = null;
  h.observe((_, input) => {
    if (heardAt === null && input.kind === 'line' && input.line.indexOf('ev ' + Proto.EV.gear + ' ') === 0) heardAt = h.t;
  });
  h.run(20000);
  assertExitAt(h, heardAt, 'P heard again');
});

test('unbuckled with the door open moves nothing outside P, rolling, with the door shut or unknown, buckled or the belt ' +
  'unknown, with the car off and no remote start heard, or on a car that never reported P', () => {
  const all = { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, doorDR: 1 };
  [['in D', { gear: D }], ['rolling', { speedKmh: 0.8 }], ['the door shut', { doorDR: 0 }], ['the door unknown', { doorDR: 3 }],
    ['buckled', { beltDR: 1 }], ['the belt unknown', { beltDR: 3 }], ['the car off', { cond: RESIDING }],
    ['the car in standby', { cond: 0x03 }]].forEach((c) => {
    const h = standingInPBuckled();
    h.at(2000, () => h.car.set(Object.assign({ beltDR: 1, doorDR: 0 }, c[1].cond ? c[1] : {}), h.t));
    h.run(9000);   // the car off: the exit at that switch-off is over
    h.settings({ enabled: false });
    h.settings({ enabled: true });
    const jobs = h.car.jobs.length;
    h.at(12000, () => h.car.set(Object.assign({}, all, c[1]), h.t));
    h.run(25000);
    assert.strictEqual(h.car.jobs.length, jobs, c[0] + ': ' + h.logs.join('\n'));
  });
  [undefined, { saved: { automatic: false } }].forEach((core) => {
    const h = manualCar({ beltDR: 1, doorDR: 0 }, { core: core });
    h.at(2000, () => h.car.set({ beltDR: 0, doorDR: 1 }, h.t));
    h.run(15000);
    assert.deepStrictEqual(h.car.jobs, [], 'never P: ' + h.logs.join('\n'));
  });
});

test('unbuckled with the door open, skipped by a rear passenger, a held seat switch or easy exit off: no try again ' +
  'while it lasts; once it has ended and begun again, the seat moves out', () => {
  const cases = [
    ['rear passenger', (h) => h.car.set({ beltRL: 1 }, h.t), (h) => h.car.set({ beltRL: 0 }, h.t), 'blocked: rear passenger'],
    ['the seat switch held', (h) => h.car.set({ seatDR: [[1, 1]] }, h.t), (h) => h.car.set({ seatDR: null }, h.t), 'ready'],
    ['easy exit off', (h) => h.settings({ enabled: false }), (h) => h.settings({ enabled: true }), 'ready'],
    ['the master switch off', (h) => h.master(false), (h) => h.master(true), 'ready'],
  ];
  cases.forEach((c) => {
    const h = standingInPBuckled();
    h.at(1500, () => c[1](h));
    h.at(2000, () => h.car.set({ beltDR: 0, doorDR: 1 }, h.t));
    h.at(6000, () => c[2](h));
    h.run(12000);
    assert.deepStrictEqual(h.car.jobs, [], c[0] + ': nothing while it lasts: ' + h.logs.join('\n'));
    assert.strictEqual(h.status, c[3], c[0]);
    if (c[0] === 'rear passenger') h.settings({ enabled: true, rearBlock: false });   // the belt is remembered
    h.at(13000, () => h.car.set({ doorDR: 0 }, h.t));
    h.at(14000, () => h.car.set({ doorDR: 1 }, h.t));
    h.run(24000);
    assertExitAt(h, 14000, c[0]);
  });
});

test('unbuckled with the door open, skipped, then a signal only unheard for a moment: it has not ended, so nothing ' +
  'moves when it is heard again', () => {
  [['the belt unknown', (h) => h.car.set({ beltDR: 3 }, h.t), (h) => h.car.set({ beltDR: 0 }, h.t)],
    ['the door unknown', (h) => h.car.set({ doorDR: 3 }, h.t), (h) => h.car.set({ doorDR: 1 }, h.t)],
    ['the gear silent', (h) => h.car.quiet(['gear'], true), (h) => h.car.quiet(['gear'], false)]].forEach((c) => {
    const h = standingInPBuckled();
    h.at(1500, () => h.car.set({ seatDR: [[1, 1]] }, h.t));
    h.at(2000, () => h.car.set({ beltDR: 0, doorDR: 1 }, h.t));
    h.at(6000, () => h.car.set({ seatDR: null }, h.t));
    h.at(9000, () => c[1](h));
    h.at(13000, () => c[2](h));
    h.run(20000);
    assert.deepStrictEqual(h.car.jobs, [], c[0] + ': ' + h.logs.join('\n'));
    h.at(21000, () => h.car.set({ doorDR: 0 }, h.t));
    h.at(22000, () => h.car.set({ doorDR: 1 }, h.t));
    h.run(32000);
    assertExitAt(h, 22000, c[0]);
  });
});

test('unbuckled with the door open after a rear-left belt was buckled during the drive: blocked, though it is ' +
  'unbuckled by then', () => {
  const h = standingInPBuckled();
  h.at(1000, () => h.car.set({ beltRL: 1 }, h.t));
  h.at(1500, () => h.car.set({ beltRL: 0 }, h.t));
  h.at(2000, () => h.car.set({ beltDR: 0, doorDR: 1 }, h.t));
  h.run(12000);
  assert.deepStrictEqual(h.car.jobs, [], h.logs.join('\n'));
  assert.strictEqual(h.status, 'blocked: rear passenger');
});

test('already unbuckled with the door open in P when easy exit first hears the car (a service start, a helper ' +
  'restart, a wake from a sleep, switched on in the app): nothing moves until it has ended and begun again', () => {
  const open = { beltDR: 0, doorDR: 1 };
  const cases = [
    ['a service start', open, () => {}],
    // the door opened while nothing was heard
    ['a helper restart', {}, (h) => { h.at(3000, () => h.input({ kind: 'helper', up: false }));
      h.at(3500, () => h.car.set(open, h.t)); h.at(4000, () => h.input({ kind: 'helper', up: true })); }],
    ['a wake', {}, (h) => { h.sleep(3000, 60000); h.at(3500, () => h.car.set(open, h.t)); }],
    ['ticked off and on', {}, (h) => { h.at(3000, () => h.settings({ enabled: false }));
      h.at(3500, () => h.car.set(open, h.t)); h.at(4000, () => h.settings({ enabled: true })); }],
  ];
  cases.forEach((c) => {
    const h = new Harness({ core: AUTOMATIC,
      car: { car: Object.assign({ cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0 }, c[1]) } });
    c[2](h);
    h.run(12000);
    assert.deepStrictEqual(h.car.jobs, [], c[0] + ': ' + h.logs.join('\n'));
    h.at(13000, () => h.car.set({ beltDR: 1 }, h.t));
    h.at(14000, () => h.car.set({ beltDR: 0 }, h.t));
    h.run(24000);
    assertExitAt(h, 14000, c[0]);
  });
});

test('already unbuckled with the door open during a remote start when easy exit first hears the car: nothing moves, ' +
  'though the condition is heard before the remote start; the door shut and opened again moves the seat out', () => {
  const cases = [
    ['a service start', { remoteStart: true, doorDR: 1 }, {}, () => {}],
    ['a helper restart', { remoteStart: true }, {}, (h) => { h.at(3000, () => h.input({ kind: 'helper', up: false }));
      h.at(3500, () => h.car.set({ doorDR: 1 }, h.t)); h.at(4000, () => h.input({ kind: 'helper', up: true })); }],
    // "no remote start" kept from before the sleep is old by the wake
    ['a wake, both begun in the sleep', { remoteStart: false }, { noWakeResend: ['remote'] }, (h) => { h.sleep(3000, 60000);
      h.at(3500, () => h.car.set({ remoteStart: true, doorDR: 1 }, h.t)); }],
  ];
  cases.forEach((c) => {
    const h = new Harness({ core: AUTOMATIC, car: Object.assign({
      car: Object.assign({ cond: 0x03, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0 }, c[1]) }, c[2]) });
    c[3](h);
    h.run(12000);
    assert.deepStrictEqual(h.car.jobs, [], c[0] + ': ' + h.logs.join('\n'));
    h.at(13000, () => h.car.set({ doorDR: 0 }, h.t));
    h.at(14000, () => h.car.set({ doorDR: 1 }, h.t));
    h.run(24000);
    assertExitAt(h, 14000, c[0]);
  });
});

test('after a wake that sends no remote-start value: a skipped exit has ended at a switch-off, and the next switch-on ' +
  'with the driver still getting out moves the seat', () => {
  const h = new Harness({ core: AUTOMATIC, car: { noWakeResend: ['remote'],
    car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0 } } });
  h.sleep(3000, 60000);
  h.at(6000, () => h.car.set({ seatDR: [[1, 1]] }, h.t));
  h.at(7000, () => h.car.set({ beltDR: 0, doorDR: 1 }, h.t));
  h.at(10000, () => h.car.set({ cond: RESIDING }, h.t));   // the switch still held: this exit is skipped too
  h.at(11000, () => h.car.set({ seatDR: null }, h.t));
  h.run(11900);
  assert.deepStrictEqual(h.car.jobs, [], h.logs.join('\n'));
  h.at(12000, () => h.car.set({ cond: DRIVING }, h.t));
  h.run(24000);
  assertExitAt(h, 12000, 'switched on again');
});

// Unbuckled at 2 s with the door open, the car on in P: the exit starts then and runs until about 7 s.
function gettingOut(opts) {
  const h = standingInPBuckled(opts);
  h.at(2000, () => h.car.set({ beltDR: 0, doorDR: 1 }, h.t));
  return h;
}

test('the exit on unbuckling: the door shutting, or a switch-off, while the seat moves leaves it moving; a switch-off ' +
  'with the seat Out moves nothing', () => {
  const h = gettingOut();
  h.at(4000, () => h.car.set({ doorDR: 0 }, h.t));
  h.run(12000);
  assertExitAt(h, 2000, 'the door shut during it');
  const jobs = h.car.jobs.length;
  switchOffAt(h, 13000);
  h.run(25000);
  assert.strictEqual(h.car.jobs.length, jobs, 'nothing more at the switch-off: ' + h.logs.join('\n'));
  assert.strictEqual(h.status, 'out');
  const h2 = gettingOut();
  switchOffAt(h2, 4000);
  h2.run(15000);
  assertExitAt(h2, 2000, 'switched off during it');
});

test('the driver buckling during the exit on unbuckling stops it and returns the seat at once with the door shut, or ' +
  'when the door shuts; unbuckled again before it has stopped, the seat stays Out', () => {
  const cases = [
    ['the door shut first', (h) => { h.at(4000, () => h.car.set({ doorDR: 0 }, h.t)); h.at(4500, () => h.car.set({ beltDR: 1 }, h.t)); }, 4500],
    ['through unknown belt values', (h) => { h.at(4000, () => h.car.set({ doorDR: 0, beltDR: 3 }, h.t));
      h.at(4500, () => h.car.set({ beltDR: 1 }, h.t)); }, 4500],
    ['the belt unknown as it stops', (h) => { h.at(4000, () => h.car.set({ doorDR: 0 }, h.t));
      h.at(4500, () => h.car.set({ beltDR: 1 }, h.t)); h.at(4700, () => h.car.set({ beltDR: 3 }, h.t));
      h.at(8000, () => h.car.set({ beltDR: 1 }, h.t)); }, 4500],
    ['the door shut later', (h) => { h.at(4500, () => h.car.set({ beltDR: 1 }, h.t)); h.at(9000, () => h.car.set({ doorDR: 0 }, h.t)); }, 9000],
  ];
  cases.forEach((c) => {
    const h = gettingOut();
    c[1](h);
    if (c[2] === 9000) {
      h.run(8900);
      assert.strictEqual(h.status, WAITS, c[0] + ': ' + h.logs.join('\n'));
      assert.ok(h.car.jobs.every((j) => j.t < 5500), c[0] + ': stopped at the buckle');
      assert.ok(h.seat().SLV > SAT - 190, c[0] + ': part way: ' + h.seat().SLV);
    }
    h.run(20000);
    const forward = h.car.jobs.filter((j) => j.dir === Proto.PLUS)[0];
    // the stop is confirmed and the session closed first (about 1.5 s); no 2 s wait for our own exit's position changes
    assert.ok(forward && forward.t >= c[2] && forward.t - c[2] < 2200, c[0] + ': ' + JSON.stringify(forward) + '\n' + h.logs.join('\n'));
    assert.ok(Math.abs(h.seat().SLV - SAT) <= TOLERANCE, c[0] + ': returned: ' + h.seat().SLV);
    assert.strictEqual(h.status, 'ready', c[0]);
    assertMotorsStopped(h);
  });
  [0, 3].forEach((then) => {   // unbuckled, and still so or unknown as it stops
    const h = gettingOut();
    h.at(4000, () => h.car.set({ doorDR: 0 }, h.t));
    h.at(4500, () => h.car.set({ beltDR: 1 }, h.t));
    h.at(4600, () => h.car.set({ beltDR: 0 }, h.t));
    h.at(4900, () => h.car.set({ beltDR: then }, h.t));
    h.run(20000);
    assert.ok(h.car.jobs.every((j) => j.dir !== Proto.PLUS), 'no return: ' + h.logs.join('\n'));
    assert.strictEqual(h.status, 'out');
  });
});

test('after the exit on unbuckling, a buckle returns the seat, and unbuckling with the door open moves it out again', () => {
  const h = gettingOut();
  h.at(10000, () => h.car.set({ doorDR: 0 }, h.t));
  h.at(11000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(20000);
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.ok(Math.abs(h.seat().SLV - SAT) <= TOLERANCE, 'returned: ' + h.seat().SLV);
  h.at(21000, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(22000, () => h.car.set({ doorDR: 1 }, h.t));
  h.run(35000);
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  const again = firstJobAfter(h, 21000);
  assert.ok(again.t >= 22000 && again.t < 22800, JSON.stringify(again));
});

test('the exit on unbuckling stops and keeps the sitting position when the car leaves P, a rear-left belt buckles, the ' +
  'seat switch is pressed or the backrest is folded', () => {
  [['out of P', { gear: D }, 'out'], ['a rear buckle', { beltRL: 1 }, 'out: rear passenger'],
    ['the seat switch', { seatDR: [[1, 1]] }, 'out'], ['a fold', { foldDR: true }, 'out']].forEach((c) => {
    const h = gettingOut();
    h.at(4500, () => h.car.set(c[1], h.t));
    h.run(20000);
    assert.ok(h.seat().SLV < SAT - 5 && h.seat().SLV > SAT - 190, c[0] + ': part way: ' + h.seat().SLV);
    assert.strictEqual(h.status, c[2], c[0]);
    assert.strictEqual(h.state.sitting.SLV, SAT, c[0]);
    assertMotorsStopped(h);
  });
});

test('the exit on unbuckling, failing with the car on: tried again as any move, Fault after the third', () => {
  const h = gettingOut({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0 }, rates: { SLV: [0, 0] } },
    core: { saved: { automatic: true }, motion: { stallCounts: 0 } } });
  h.run(60000);
  assert.strictEqual(tries(h).length, 3, h.logs.join('\n'));
  assert.ok(/^fault: /.test(h.status), h.status);
});

test('a remote start running and nobody in: getting in (the door open, unbuckled, in P) moves the seat out for the ' +
  'entry at once; the remote start alone moves nothing', () => {
  [true, false].forEach((remote) => {
    const h = new Harness({ core: AUTOMATIC, car: { car: { cond: 0x03, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0 } } });
    if (remote) h.at(2000, () => h.car.set({ remoteStart: true }, h.t));
    h.run(9999);
    assert.deepStrictEqual(h.car.jobs, [], 'the remote start alone');
    h.at(10000, () => h.car.set({ doorDR: 1 }, h.t));
    h.at(10034, () => h.car.set({ cond: RESIDING }, h.t));
    h.run(25000);
    if (remote) assertExitAt(h, 10000, 'the entry');
    else assert.deepStrictEqual(h.car.jobs, [], 'no remote start: ' + h.logs.join('\n'));
  });
});

const EXIT_WAITS = /the exit waits for the seat module/;

// gettingOut at 4 s, its exit waiting since 2 s for the car, which moves the seat by counts from 0.5 s (its first
// position event comes 1 s later).
function exitWaiting(counts) {
  const h = gettingOut();
  h.at(500, () => h.car.driveTo('SLV', SAT + counts, h.t));
  h.run(4000);
  assert.ok(h.logs.indexOf('2000 unbuckled with the door open in P: the exit waits for the seat module to stop moving the seat') >= 0,
    h.logs.join('\n'));
  return h;
}

test('the exit on unbuckling while the car moves the seat by itself (someone getting in during a remote start) waits ' +
  'until the seat has been still for 2 s; the sitting position is where the car put it', () => {
  const h = new Harness({ core: AUTOMATIC, car: { car: { cond: 0x03, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0, remoteStart: true } } });
  let end = null;
  h.at(8500, () => { end = Math.ceil(h.car.driveTo('SLV', SAT + 200, h.t)); });
  h.at(10000, () => h.car.set({ doorDR: 1 }, h.t));
  h.run(30000);
  assert.ok(end > 11000, 'the car still moves the seat when the door opens: ' + end);
  assert.strictEqual(h.logs.filter((l) => EXIT_WAITS.test(l)).length, 1, h.logs.join('\n'));
  assert.ok(h.logs.some((l) => /unbuckled with the door open in P for \d\.\d s: exit$/.test(l)), h.logs.join('\n'));
  const first = firstJobAfter(h, 0);
  assert.ok(first && first.t >= end + 2000 && first.t < end + 2000 + 1000 + 800, end + ': ' + JSON.stringify(first));
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  assert.ok(Math.abs(h.state.sitting.SLV - (SAT + 200)) <= TOLERANCE, JSON.stringify(h.state.sitting));
  assertMotorsStopped(h);
});

test('the exit on unbuckling waiting for the car to stop moving the seat is dropped by a buckle, the door shutting, ' +
  'the seat switch, a memory button, easy exit off or a sleep, and after 20 s; a switch-off meanwhile exits at once', () => {
  const waiting = exitWaiting;
  [['a sleep', (h) => h.sleep(h.t, 60000)], ['a buckle', (h) => h.car.set({ beltDR: 1 }, h.t)], ['the door', (h) => h.car.set({ doorDR: 0 }, h.t)],
    ['the seat switch', (h) => { h.car.set({ seatDR: [[1, 1]] }, h.t); h.at(h.t + 500, () => h.car.set({ seatDR: null }, h.t)); }],
    ['memory 1', (h) => { h.car.set({ seatMem1: true }, h.t); h.at(h.t + 500, () => h.car.set({ seatMem1: false }, h.t)); }],
    ['easy exit off and on', (h) => { h.settings({ enabled: false }); h.settings({ enabled: true }); }]].forEach((c) => {
    const h = waiting(200);
    h.at(4500, () => c[1](h));
    h.run(30000);
    assert.deepStrictEqual(h.car.jobs, [], c[0] + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.status, 'ready', c[0]);
  });
  const long = waiting(1500);   // about 33 s
  long.run(60000);
  assert.deepStrictEqual(long.car.jobs, [], long.logs.join('\n'));
  assert.ok(long.logs.some((l) => /^22\d\d\d .*still moves the seat after the exit waited 20 s: no exit/.test(l)), long.logs.join('\n'));
  const off = waiting(400);
  switchOffAt(off, 5000);
  off.run(5100);
  assert.strictEqual(off.status, 'exiting', off.logs.join('\n'));
  assert.deepStrictEqual(off.logs.filter((l) => /^5\d\d\d .*(switched off|unbuckled)/.test(l)).map((l) => l.replace(/^\d+ /, '')), [
    'switched off while standing: exit',
    'unbuckled with the door open for 3.0 s, waiting for the seat module: the switch-off\'s exit runs (the car is off)']);
});

test('the exit on unbuckling waiting for the seat module: a rear-left belt buckled meanwhile blocks it, also once ' +
  'unbuckled again', () => {
  const h = exitWaiting(200);
  h.at(4500, () => h.car.set({ beltRL: 1 }, h.t));
  h.at(5000, () => h.car.set({ beltRL: 0 }, h.t));
  h.run(30000);
  assert.deepStrictEqual(h.car.jobs, [], h.logs.join('\n'));
  assert.strictEqual(h.status, 'blocked: rear passenger');
});

test('the exit on unbuckling waiting for the seat module: a belt unknown for a moment does not start the 20 s over, ' +
  'whether the seat is still moving at their end or not', () => {
  const blip = (h, from, to) => { h.at(from, () => h.car.set({ beltDR: 3 }, h.t)); h.at(to, () => h.car.set({ beltDR: 0 }, h.t)); };
  const short = exitWaiting(200);
  blip(short, 5000, 5300);
  short.run(30000);
  assert.strictEqual(short.status, 'out', 'still within the 20 s: ' + short.logs.join('\n'));

  const moving = exitWaiting(1500);   // about 33 s
  blip(moving, 15000, 15300);
  moving.run(60000);
  assert.deepStrictEqual(moving.car.jobs, [], moving.logs.join('\n'));
  assert.ok(moving.logs.some((l) => /^22\d\d\d .*still moves the seat after the exit waited 20 s: no exit/.test(l)), moving.logs.join('\n'));

  const still = exitWaiting(200);
  blip(still, 5000, 25000);
  still.run(60000);
  assert.deepStrictEqual(still.car.jobs, [], still.logs.join('\n'));
  assert.ok(still.logs.some((l) => /^25\d\d\d .*, over 20 s after the exit began to wait for the seat module: no exit/.test(l)),
    still.logs.join('\n'));
});

test('the exit on unbuckling waiting for the seat module: easy exit switched off and on while the belt is unknown drops ' +
  'the wait', () => {
  const h = exitWaiting(200);
  h.at(4100, () => h.car.set({ beltDR: 3 }, h.t));
  h.at(4300, () => h.settings({ enabled: false }));
  h.at(6000, () => h.settings({}));
  h.at(9000, () => h.car.set({ beltDR: 0 }, h.t));
  h.run(30000);
  assert.deepStrictEqual(h.car.jobs, [], h.logs.join('\n'));
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
});

test('unbuckled with the door open while the driver\'s backrest is folded: no exit, also once it is raised; the next ' +
  'switch-off exits', () => {
  // folded before the exit is due, and folded while it waits for the car to stop moving the seat
  [1500, 4000].forEach((foldedAt) => {
    const h = gettingOut();
    if (foldedAt > 2000) h.at(500, () => h.car.driveTo('SLV', SAT + 200, h.t));
    h.at(foldedAt, () => h.car.set({ foldDR: true }, h.t));
    h.at(10000, () => h.car.set({ foldDR: false }, h.t));
    h.run(25000);
    assert.deepStrictEqual(h.car.jobs, [], foldedAt + ': ' + h.logs.join('\n'));
    assert.ok(h.logs.some((l) => /the backrest is folded: no exit/.test(l)), h.logs.join('\n'));
    switchOffAt(h, 26000);
    h.run(40000);
    assert.strictEqual(h.status, 'out', foldedAt + ': ' + h.logs.join('\n'));
  });
});

// gettingOut (at 2 s) with this driver profile heard from the start.
function gettingOutAs(profile) {
  return gettingOut({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0, profile: profile } } });
}

test('a driver profile change just before the exit on unbuckling: it waits 2 s from the change, though the seat has ' +
  'not moved yet, and on while it does; the first number heard, or an unknown one, delays nothing', () => {
  const still = gettingOutAs(1);
  still.at(1956, () => still.car.set({ profile: 2 }, still.t));   // as long before the door as at visit 8's entry
  still.run(20000);
  const first = firstJobAfter(still, 0);
  assert.ok(first && first.t >= 3956 && first.t < 4756, JSON.stringify(first) + '\n' + still.logs.join('\n'));

  const moved = gettingOutAs(1);
  let end = null;
  moved.at(1956, () => moved.car.set({ profile: 2 }, moved.t));
  // the first position event comes 1 s later: 1.2 s after the profile change, the longest seen on the car
  moved.at(2156, () => { end = Math.ceil(moved.car.driveTo('SLV', SAT + 200, moved.t)); });
  moved.run(30000);
  assert.ok(firstJobAfter(moved, 0).t >= end + 2000, moved.logs.join('\n'));
  assert.ok(Math.abs(moved.state.sitting.SLV - (SAT + 200)) <= TOLERANCE, JSON.stringify(moved.state.sitting));

  [[null, 2], [1, 14], [1, 1]].forEach((c) => {
    const h = gettingOutAs(c[0]);
    h.at(1956, () => h.car.set({ profile: c[1] }, h.t));
    h.run(15000);
    assertExitAt(h, 2000, JSON.stringify(c));
  });
});

test('a driver profile change just after the exit on unbuckling started: the exit stops, the car puts the seat where the ' +
  'new profile has it, and no sitting position is kept; the seat moves out the next time', () => {
  [44, 300, 700, 1200].forEach((ms) => {
    [150, 1000].forEach((lag) => {   // from the number to the car moving the seat
      const h = gettingOutAs(1);
      const what = 'changed after ' + ms + ' ms, the seat driven ' + lag + ' ms later: ';
      h.at(2000 + ms, () => h.car.set({ profile: 2 }, h.t));
      h.at(2000 + ms + lag, () => h.car.driveTo('SLV', SAT + 200, h.t));
      h.run(20000);
      assert.ok(h.logs.indexOf('2000 unbuckled with the door open in P: exit') >= 0, what + h.logs.join('\n'));
      assert.ok(h.logs.some((l) => /move stopped: profile changed/.test(l)), what + h.logs.join('\n'));
      if (ms <= 300) assert.deepStrictEqual(h.car.jobs, [], what + 'stopped before any motor');
      assert.ok(h.car.jobs.every((j) => j.t < 2000 + ms + 300 || j.dir === 0), what + 'only STOPs after the change');
      assertMotorsStopped(h);
      assert.strictEqual(h.seat().SLV, SAT + 200, what + 'where the car put it');
      assert.strictEqual(h.state.sitting, null, what + 'no sitting position');
      assert.strictEqual(h.status, 'ready', what + h.logs.join('\n'));
      const before = h.car.jobs.length;
      h.at(21000, () => h.car.set({ doorDR: 0 }, h.t));
      h.at(22000, () => h.car.set({ doorDR: 1 }, h.t));
      h.run(35000);
      assert.ok(h.car.jobs[before] && h.car.jobs[before].t - 22000 < 800, what + h.logs.join('\n'));
      assert.ok(Math.abs(h.state.sitting.SLV - (SAT + 200)) <= TOLERANCE, what + JSON.stringify(h.state.sitting));
      assert.strictEqual(h.status, 'out', what + h.logs.join('\n'));
    });
  });
});

// Another driver after a sleep: the car off in P, unbuckled, the door shut, profile 1 heard; the head unit sleeps at
// 3 s and wakes at 4 s with the car on (or a remote start) and the driver profile set to `after` while it slept (the
// car sends it again at wake, 240 ms after the condition: at 4240). The driver's door opens at `doorAt`.
const PROFILE_AT_WAKE = 4240;
function wokeAs(after, doorAt, remote) {
  const h = new Harness({ core: AUTOMATIC,
    car: { car: { cond: RESIDING, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0, profile: 1, remoteStart: false } } });
  h.sleep(3000, 60000);
  h.at(3100, () => h.car.set(Object.assign({ profile: after }, remote ? { remoteStart: true } : { cond: DRIVING }), h.t));
  h.at(doorAt, () => h.car.set({ doorDR: 1 }, h.t));
  return h;
}

test('another driver\'s profile number first heard after a sleep, just before the door: the exit on unbuckling waits ' +
  '2 s from it, and on while the car moves the seat, and keeps where the car put it; also after two sleeps with no number ' +
  'heard between them', () => {
  [false, true].forEach((remote) => {
    [150, 200].forEach((lag) => {   // from the number to the car moving the seat (its first position event 1 s later)
      const what = (remote ? 'a remote start' : 'the car on') + ', the seat driven ' + lag + ' ms after the number: ';
      const h = wokeAs(2, PROFILE_AT_WAKE + 44, remote);   // 44 ms before the door, the gap measured on the car
      let end = null;
      h.at(PROFILE_AT_WAKE + lag, () => { end = Math.ceil(h.car.driveTo('SLV', SAT + 200, h.t)); });
      h.run(30000);
      assert.ok(h.logs.some((l) => /the exit waits for the seat module/.test(l)), what + h.logs.join('\n'));
      const first = firstJobAfter(h, 0);
      assert.ok(first && first.t >= end + 2000, what + JSON.stringify(first) + '\n' + h.logs.join('\n'));
      assert.ok(Math.abs(h.state.sitting.SLV - (SAT + 200)) <= TOLERANCE, what + JSON.stringify(h.state.sitting));
      assert.strictEqual(h.status, 'out', what + h.logs.join('\n'));
    });
  });

  // the profile not sent at the first wake (4 s); a second sleep at 5 s, and at its wake (6 s) the 2 is first heard
  const h = wokeAs(2, 6284, false);
  h.at(2900, () => h.car.quiet(['profile'], true));
  h.sleep(5000, 60000);
  h.at(5100, () => h.car.quiet(['profile'], false));
  h.run(30000);
  assert.strictEqual(h.logs.filter((l) => /woke from a sleep/.test(l)).length, 2, h.logs.join('\n'));
  assert.ok(h.logs.some((l) => /^6284 .*the exit waits for the seat module/.test(l)), h.logs.join('\n'));
  assert.ok(firstJobAfter(h, 0).t >= 6240 + 2000, h.logs.join('\n'));
});

test('another driver\'s profile number first heard after a sleep, just after the door: the exit on unbuckling had ' +
  'started with the number from before the sleep, so it stops, and no sitting position is kept', () => {
  [false, true].forEach((remote) => {
    [150, 1000].forEach((lag) => {
      const what = (remote ? 'a remote start' : 'the car on') + ', the seat driven ' + lag + ' ms after the number: ';
      const door = 4300;
      const h = wokeAs(1, door, remote);
      h.at(2900, () => h.car.quiet(['profile'], true));   // not sent again at the wake: first heard 300 ms after the door
      h.at(door + 300, () => { h.car.quiet(['profile'], false); h.car.set({ profile: 2 }, h.t); });
      h.at(door + 300 + lag, () => h.car.driveTo('SLV', SAT + 200, h.t));
      h.run(25000);
      assert.ok(h.logs.indexOf(door + ' unbuckled with the door open in P: exit') >= 0, what + h.logs.join('\n'));
      assert.ok(h.logs.some((l) => /driver profile changed \(1 -> 2\)/.test(l)), what + h.logs.join('\n'));
      assert.deepStrictEqual(h.car.jobs, [], what + 'stopped before any motor');
      assert.strictEqual(h.seat().SLV, SAT + 200, what + 'where the car put it');
      assert.strictEqual(h.state.sitting, null, what + 'no sitting position');
      assert.strictEqual(h.status, 'ready', what + h.logs.join('\n'));
    });
  });
});

test('the same profile number after a sleep, before or after the door, delays and stops nothing; after a helper ' +
  'restart the first number heard counts as no change, as after a start', () => {
  [false, true].forEach((remote) => {
    // the number 44 ms before the door, and 300 ms after it (not sent at the wake: one line then)
    [PROFILE_AT_WAKE + 44, 4300].forEach((door) => {
      const h = wokeAs(1, door, remote);
      if (door === 4300) {
        h.at(2900, () => h.car.quiet(['profile'], true));
        h.at(door + 300, () => h.input({ kind: 'line', line: 'ev ' + Proto.EV.profile + ' 01' }));
      }
      h.run(20000);
      assertExitAt(h, door, (remote ? 'a remote start' : 'the car on') + ', the door at ' + door);
      assert.ok(!h.logs.some((l) => /profile changed/.test(l)), h.logs.join('\n'));
      assert.strictEqual(h.status, 'out', h.logs.join('\n'));
    });
  });

  [[5044, 5000], [5000, 5300]].forEach((c) => {   // [the door, the first number after the restart]
    const what = 'a helper restart, the door at ' + c[0] + ', the number at ' + c[1];
    const h = new Harness({ core: AUTOMATIC,
      car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0, profile: 1 } } });
    h.at(2900, () => h.car.quiet(['profile'], true));
    h.at(3000, () => h.input({ kind: 'helper', up: false }));
    h.at(4000, () => h.input({ kind: 'helper', up: true }));
    h.at(c[1], () => { h.car.quiet(['profile'], false); h.car.set({ profile: 2 }, h.t); });
    h.at(c[0], () => h.car.set({ doorDR: 1 }, h.t));
    h.run(20000);
    assertExitAt(h, c[0], what);
    assert.ok(!h.logs.some((l) => /profile changed/.test(l)), what + h.logs.join('\n'));
    assert.strictEqual(h.status, 'out', what + h.logs.join('\n'));
  });
});

test('unbuckling with the door open right after a return: the return\'s own position changes delay nothing', () => {
  const h = gettingOut();
  h.at(10000, () => h.car.set({ doorDR: 0 }, h.t));
  h.at(11000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(11100);
  while (h.status !== 'ready' && h.t < 30000) h.run(h.t + 50);
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  const from = h.t + 50;
  h.at(from, () => h.car.set({ beltDR: 0, doorDR: 1 }, h.t));
  h.run(from);
  assert.strictEqual(h.status, 'exiting', h.logs.join('\n'));
});

// --- a missed return event ----------------------------------------------------------------------------------------

const GEAR_R = 2;
const WAITS = 'out: returns when the door shuts';

// The first motor job at or after t, or null.
function firstJobAfter(h, t) { return h.car.jobs.filter((j) => j.t >= t)[0] || null; }

test('the driver\'s door open at the buckle or the switch-on, nothing moves then; the app ' +
  'says the seat returns when the door shuts, and shutting it returns the seat at once', () => {
  [['buckle', (h) => h.car.set({ beltDR: 1 }, h.t)],
    ['switch-on, not buckled', (h) => { h.car.set({ cond: READY }, h.t); h.at(h.t + 500, () => h.car.set({ cond: DRIVING }, h.t)); }],
    ['buckle and switch-on', (h) => { h.car.set({ beltDR: 1 }, h.t); h.at(h.t + 2000, () => h.car.set({ cond: READY }, h.t)); }],
  ].forEach((c) => {
    const h = standingInPBuckled();
    h.run(500);
    const sat = h.seat();
    outAndBackIn(h, { shut: false });
    h.at(25000, () => c[1](h));
    h.run(35000);
    assert.ok(h.car.jobs.every((j) => j.t < 9000), c[0] + ': nothing moves while the door is open');
    assert.strictEqual(h.status, WAITS, c[0]);
    h.at(36000, () => h.car.set({ doorDR: 0 }, h.t));
    h.run(55000);
    const first = firstJobAfter(h, 36000);
    assert.ok(first && first.t - 36000 < 800, c[0] + ': the return starts at once when the door shuts');
    assert.ok(Math.abs(h.seat().SLV - sat.SLV) <= TOLERANCE, c[0] + ': fore-aft ' + sat.SLV + ' -> ' + h.seat().SLV);
    assert.deepStrictEqual(h.statuses.slice(-3), ['out', 'returning', 'ready'], c[0]);
    assertMotorsStopped(h);
  });
});

test('at the door shutting the driver must still be buckled or the car still on; otherwise nothing moves and the ' +
  'trigger is gone', () => {
  const h = standingInPBuckled();
  outAndBackIn(h, { shut: false });
  h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
  h.at(27000, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(30000, () => h.car.set({ doorDR: 0 }, h.t));
  h.run(50000);
  assert.ok(h.car.jobs.every((j) => j.t < 9000), 'nothing moves');
  assert.strictEqual(h.status, 'out', 'no longer waiting');
  // the trigger is gone: opening and shutting the door again moves nothing either
  h.at(51000, () => h.car.set({ doorDR: 1 }, h.t));
  h.at(52000, () => h.car.set({ doorDR: 0 }, h.t));
  h.run(60000);
  assert.ok(h.car.jobs.every((j) => j.t < 9000), 'nothing moves at a second shut');
});

test('the driver unbuckling while the return waits for the door forgets it, the car on or not and whichever event it ' +
  'waits from; an unknown belt value alone does not', () => {
  const cases = [
    ['buckled', [{ beltDR: 1 }, { beltDR: 0 }], false],
    ['buckled, through an unknown value', [{ beltDR: 1 }, { beltDR: 3 }, { beltDR: 0 }], false],
    ['switched on, then buckled', [{ cond: ENDING }, { cond: RESIDING }, { cond: READY }, { beltDR: 1 }, { beltDR: 0 }], false],
    ['buckled, then unknown', [{ beltDR: 1 }, { beltDR: 3 }], true],
    ['switched on, never buckled', [{ cond: ENDING }, { cond: RESIDING }, { cond: READY }], true],
  ];
  cases.forEach((c) => {
    const h = gettingOut();   // out by about 8 s, the car on, the door open
    c[1].forEach((patch, i) => h.at(12000 + i * 1000, () => h.car.set(patch, h.t)));
    h.run(19000);
    assert.strictEqual(h.status, c[2] ? WAITS : 'out', c[0] + ': ' + h.logs.join('\n'));
    h.at(20000, () => h.car.set({ doorDR: 0 }, h.t));
    h.run(35000);
    assert.strictEqual(h.status, c[2] ? 'ready' : 'out', c[0] + ': ' + h.logs.join('\n'));
    if (!c[2]) assert.strictEqual(firstJobAfter(h, 12000), null, c[0] + ': nothing moves');
  });
});

test('the driver unbuckling while the return waits for the seat module forgets it, with the car on; a new buckle ' +
  'returns the seat', () => {
  const h = gettingOut();
  h.at(10000, () => h.car.set({ doorDR: 0 }, h.t));
  h.at(12000, () => h.car.driveTo('SLV', SAT, h.t));   // about 4.4 s
  h.at(14000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(14100);
  assert.ok(h.logs.some((l) => MODULE_WAIT.test(l)), h.logs.join('\n'));
  h.at(15000, () => h.car.set({ beltDR: 0 }, h.t));
  h.run(30000);
  assert.strictEqual(firstJobAfter(h, 12000), null, h.logs.join('\n'));
  assert.strictEqual(h.status, 'out');
  h.at(31000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(45000);
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
});

test('switched on during a remote start: the seat returns as at any switch-on, at once with the door shut, or when ' +
  'the door shuts, also while the remote start is still reported active', () => {
  [25000, 30000].forEach((shutAt) => {
    const h = standingInPBuckled();
    outAndBackIn(h, { shut: false });
    h.at(15000, () => h.car.set({ cond: 0x03, remoteStart: true }, h.t));
    h.at(shutAt, () => h.car.set({ doorDR: 0 }, h.t));
    h.at(28000, () => h.car.set({ cond: READY }, h.t));
    h.at(28120, () => h.car.set({ cond: DRIVING }, h.t));
    h.run(27999);
    assert.ok(h.car.jobs.every((j) => j.t < 9000), 'nothing at the remote start or the entry');
    h.run(29900);
    if (shutAt === 30000) assert.strictEqual(h.status, WAITS);
    h.run(45000);
    const from = Math.max(28000, shutAt);
    const first = firstJobAfter(h, 9000);
    assert.ok(first && first.t >= from && first.t - from < 800, 'door shut at ' + shutAt + ': ' + h.logs.join('\n'));
    assert.ok(Math.abs(h.seat().SLV - SAT) <= TOLERANCE, 'returned: ' + h.seat().SLV);
    assert.strictEqual(h.status, 'ready');
    assertMotorsStopped(h);
  });
});

test('the remembered trigger is forgotten at a switch-off, a sleep, a helper restart, a press of the seat ' +
  'switch or of memory 1 or 2, and easy exit switched off and on; the door shutting then moves nothing', () => {
  const cases = [
    ['a switch-off', (h) => { h.car.set({ cond: READY }, h.t); h.at(h.t + 2000, () => switchOffAt(h, h.t)); }],
    ['a sleep', (h) => h.sleep(h.t + 1000, 60000)],
    ['a helper restart', (h) => { h.input({ kind: 'helper', up: false }); h.at(h.t + 1000, () => h.input({ kind: 'helper', up: true })); }],
    ['the seat switch', (h) => { h.car.set({ seatDR: [[1, 1]] }, h.t); h.at(h.t + 300, () => h.car.set({ seatDR: null }, h.t)); }],
    ['memory 1', (h) => { h.car.set({ seatDR: [[9, 1]] }, h.t); h.at(h.t + 300, () => h.car.set({ seatDR: null }, h.t)); }],
    ['memory 2', (h) => { h.car.set({ seatDR: [[9, 2]] }, h.t); h.at(h.t + 300, () => h.car.set({ seatDR: null }, h.t)); }],
    ['easy exit off and on', (h) => { h.settings({ enabled: false }); h.at(h.t + 1000, () => h.settings({ enabled: true })); }],
  ];
  cases.forEach((c) => {
    const h = standingInPBuckled();
    outAndBackIn(h, { shut: false });
    h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));   // buckled with the door open: remembered
    h.at(26000, () => c[1](h));
    h.at(32000, () => h.car.set({ doorDR: 0 }, h.t));   // still buckled
    h.run(25500);
    assert.strictEqual(h.status, WAITS, c[0] + ': waiting before');
    h.run(50000);
    assert.ok(h.car.jobs.every((j) => j.t < 9000), c[0] + ': nothing moves at the door shutting: ' +
      JSON.stringify(h.car.jobs.filter((j) => j.t >= 9000).slice(0, 2)));
    assert.strictEqual(h.status.split(':')[0], 'out', c[0]);
    assert.notStrictEqual(h.status, WAITS, c[0]);
  });
});

test('after a sleep the car does not send the remote-start value again; a switch-on with ' +
  'the door shut and no buckle returns the seat, and shifting into R or D 0.5 s after the return started does not ' +
  'stop it (the return is forward)', () => {
  [null, GEAR_R, D].forEach((gear) => {
    const h = standingInPBuckled({ car: { noWakeResend: ['remote'], car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0 } } });
    h.run(500);
    const sat = h.seat();
    outAndBackIn(h);                                       // the door shut again at 20 s, unbuckled
    h.at(25000, () => h.car.set({ cond: 0x03 }, h.t));     // standby: locked
    h.sleep(30000, 13 * 3600 * 1000);                      // 13 h; wakes at 31 s
    h.at(40000, () => h.car.set({ cond: READY }, h.t));
    h.at(40400, () => h.car.set({ cond: DRIVING }, h.t));
    // the first motor job goes out about 0.4 s after the switch-on: the gear 0.5 s after it
    if (gear !== null) h.at(40900, () => h.car.set({ gear: gear, speedKmh: 2 }, h.t));
    h.run(39000);
    assert.ok(h.logs.some((l) => /woke from a sleep/.test(l)), 'the wake was seen');
    h.run(60000);
    const first = firstJobAfter(h, 40000);
    if (gear !== null) assert.ok(first && first.t < 40900, 'the gear comes after the return started');
    const label = gear === null ? 'in P' : 'gear ' + gear;
    assert.ok(first && first.t - 40000 < 800, label + ': the return starts at the switch-on');
    assert.ok(Math.abs(h.seat().SLV - sat.SLV) <= TOLERANCE, label + ': fore-aft ' + sat.SLV + ' -> ' + h.seat().SLV);
    assert.deepStrictEqual(h.statuses.slice(-2), ['returning', 'ready'], label);
    assertMotorsStopped(h);
  });
});

test('a remote start heard active before a sleep is kept across it (the car does not send it again): getting in after ' +
  'the wake moves the seat out for the entry; with the remote start never heard, it does not', () => {
  [false, true].forEach((unheard) => {
    const h = new Harness({ core: AUTOMATIC, car: { noWakeResend: ['remote'], quiet: unheard ? ['remote'] : [],
      car: { cond: 0x03, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0, remoteStart: true } } });
    h.sleep(5000, 600000);
    h.at(20000, () => h.car.set({ doorDR: 1 }, h.t));
    h.run(35000);
    if (unheard) assert.deepStrictEqual(h.car.jobs, [], 'never heard: ' + h.logs.join('\n'));
    else assertExitAt(h, 20000, 'kept across the sleep');
  });
});

// The belts message as the car sends it, with the driver's belt dr and the others o (signals.js layout).
function beltHex(dr, o) {
  const b = [0, 0xf1, 0xf0 | dr, 0xe0 | (o === undefined ? 0 : o), 0xf0 | (o === undefined ? 0 : o), 0xf0 | (o === undefined ? 0 : o), 0xaa];
  let c = 0;
  for (let i = 1; i < b.length; i++) { c ^= b[i]; for (let k = 0; k < 8; k++) c = ((c << 1) & 255) ^ ((c & 128) ? 0x1d : 0); }
  b[0] = c ^ 0x21;
  return Proto.hexOf(b);
}
const BAD_CRC = '61faf1e0f0f0aa';

test('a buckle through unknown belt values: the driver\'s belt 0, then only unknown values (3, a bad CRC, nothing heard), then 1 ' +
  'within 30 s of the last 0 is a buckle; later, or with a 1 heard before the unknown, it is not', () => {
  const buckles = (seq) => {
    const car = signals.init();
    let n = 0;
    seq.forEach((s) => {
      const hex = s[1] === 'bad' ? BAD_CRC : beltHex(s[1], s[2]);
      n += signals.onEvent(car, { key: Proto.EV.belt, hex: hex }, s[0]).filter((e) => e.type === 'buckled' && e.seat === 'driver').length;
    });
    return n;
  };
  assert.strictEqual(buckles([[0, 0], [18000, 3, 3], [18200, 1]]), 1, '0, silent 18 s, every belt 3, then 1');
  assert.strictEqual(buckles([[0, 0], [100, 'bad'], [300, 1]]), 1, '0, a bad CRC, 1');
  assert.strictEqual(buckles([[0, 0], [100, 3], [200, 'bad'], [29900, 3], [30000, 1]]), 1, 'the 1 exactly 30 s after the 0');
  assert.strictEqual(buckles([[0, 0], [100, 3], [30001, 1]]), 0, 'the 1 more than 30 s after the last 0');
  assert.strictEqual(buckles([[0, 0], [10000, 0], [20000, 3], [39000, 1]]), 1, 'within 30 s of the LAST 0');
  assert.strictEqual(buckles([[0, 0], [100, 1], [200, 3], [300, 1]]), 1, 'a 1 heard before the unknown: one buckle only');
  assert.strictEqual(buckles([[0, 3], [100, 1]]), 0, 'no 0 heard: no buckle');
  assert.strictEqual(buckles([[0, 0], [100, 2], [200, 1]]), 0, '2 (no seat) is not unknown');
});

test('visit 8\'s R: after a wake the belts say 0, go silent 18 s, come back with every belt unknown (3) and ' +
  'the driver 1 0.2 s later; that buckle returns the seat', () => {
  const h = standingInPBuckled();
  h.run(500);
  const sat = h.seat();
  outAndBackIn(h);                                   // unbuckled, the door shut at 20 s
  h.sleep(25000, 120000);                            // wakes at 26 s: the belts are heard as 0 again
  h.at(27000, () => h.car.quiet(['belt'], true));
  h.at(27000 + 18000, () => { h.car.quiet(['belt'], false); h.car.set({ beltDR: 3, beltPS: 3, beltRL: 3, beltRR: 3 }, h.t); });
  h.at(27000 + 18400, () => h.car.set({ beltDR: 1, beltPS: 0, beltRL: 0, beltRR: 0 }, h.t));
  h.run(45000);
  assert.ok(h.car.jobs.every((j) => j.t < 9000), 'nothing moves before the buckle');
  h.run(65000);
  const first = firstJobAfter(h, 45400);
  assert.ok(first && first.t - 45400 < 800, 'the return starts at the buckle');
  assert.ok(Math.abs(h.seat().SLV - sat.SLV) <= TOLERANCE, 'fore-aft ' + sat.SLV + ' -> ' + h.seat().SLV);
});

test('a 0 heard before a sleep gives no buckle through unknown after the wake', () => {
  const h = standingInPBuckled();
  outAndBackIn(h);
  h.at(24000, () => h.car.quiet(['belt'], true));    // the last 0 heard before the sleep
  h.sleep(25000, 120000);                            // wakes at 26 s, the belts stay silent
  h.at(28000, () => { h.car.quiet(['belt'], false); h.car.set({ beltDR: 3 }, h.t); });
  h.at(28200, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(50000);
  assert.ok(h.car.jobs.every((j) => j.t < 9000), 'nothing moves');
});

test('a step of the wall clock with no sleep (the car setting it) keeps every reading, right after a wake (0.34 s, ' +
  '6.4 s) or a minute after it, either way, of 1.3 s to 61 s: it is logged as a step, and a belt heard 0 then ' +
  'silent still makes the buckle; a second sleep right after the wake is a sleep, and the belt is stale', () => {
  const run = (after, ms, sleep) => {
    const h = standingInPBuckled();
    outAndBackIn(h);
    h.sleep(25000, 3600000);                         // wakes at 26 s; the belts are sent again (0)
    h.at(26000 + after - 100, () => h.car.quiet(['belt'], true));
    h.at(26000 + after, () => { if (sleep) h.slept(ms); else h.wallShift += ms; });
    h.at(26000 + after + 3000, () => { h.car.quiet(['belt'], false); h.car.set({ beltDR: 1 }, h.t); });
    h.run(26000 + after + 20000);
    return h;
  };
  const woke = (h) => h.logs.filter((l) => /woke from a sleep of/.test(l));
  [[340, -1500], [6400, 1300], [6400, -1300], [60000, -9100], [60000, 8200], [340, 61000]].forEach((c) => {
    const label = c[1] + ' ms, ' + c[0] + ' ms after the wake';
    const h = run(c[0], c[1]);
    assert.deepStrictEqual(woke(h).map((l) => l.replace(/^\d+ /, '')), ['woke from a sleep of 3600 s: every reading is stale'],
      label + ': ' + h.logs.join('\n'));
    const stepped = 'the wall clock stepped ' + Math.round(c[1] / 1000) + ' s (no sleep): the readings are kept';
    assert.ok(h.logs.some((l) => l.indexOf(stepped) >= 0), label + ': ' + h.logs.join('\n'));
    assert.ok(firstJobAfter(h, 26000 + c[0] + 3000), label + ': the buckle returns the seat');
  });
  const again = run(340, 61000, true);
  assert.strictEqual(woke(again).length, 2, again.logs.join('\n'));
  assert.ok(/woke from a sleep of 61 s/.test(woke(again)[1]), woke(again)[1]);
  assert.ok(!again.logs.some((l) => /stepped/.test(l)), 'a sleep is no step: ' + again.logs.join('\n'));
  assert.ok(!firstJobAfter(again, 29340), 'the belt heard before it is stale: no buckle');
});

test('a step of the wall clock with no sleep keeps the speed, which the car sends only when it changes: a ' +
  'switch-off in P after a step of -9 s, +8 s or ±1.3 s exits; a step of 1 s or less is not logged', () => {
  [-9100, 8200, 1300, -1300, 1000, -400].forEach((ms) => {
    const h = standingInPBuckled();
    h.at(3000, () => { h.wallShift += ms; });
    switchOffAt(h, 5000);
    h.run(8000);
    assert.ok(firstJobAfter(h, 5000), ms + ' ms: the exit at the switch-off: ' + h.logs.join('\n'));
    assert.ok(!h.logs.some((l) => /woke from a sleep/.test(l)), ms + ' ms: ' + h.logs.join('\n'));
    assert.strictEqual(h.logs.filter((l) => /the wall clock stepped/.test(l)).length, Math.abs(ms) > 1000 ? 1 : 0,
      ms + ' ms: ' + h.logs.join('\n'));
  });
});

test('with no boot clock (/proc/uptime unreadable) the wall clock against the monotonic one tells a sleep: a real ' +
  'sleep makes every reading stale, and so does a step of more than 1 s either way, also right after a wake (the ' +
  'safe side)', () => {
  const h = standingInPBuckled({ bootless: true });
  outAndBackIn(h);
  h.at(24000, () => h.car.quiet(['belt'], true));    // the last 0 heard before the sleep
  h.sleep(25000, 120000);                            // wakes at 26 s, the belts stay silent
  h.at(28000, () => { h.car.quiet(['belt'], false); h.car.set({ beltDR: 3 }, h.t); });
  h.at(28200, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(50000);
  assert.ok(h.car.jobs.every((j) => j.t < 9000), 'nothing moves');
  assert.ok(h.logs.some((l) => /woke from a sleep of 120 s: every reading is stale/.test(l)), h.logs.join('\n'));
  [-9100, 1300].forEach((ms) => {
    const s = standingInPBuckled({ bootless: true });
    s.sleep(1000, 60000);                            // wakes at 2 s
    s.at(3000, () => { s.wallShift += ms; });
    switchOffAt(s, 5000);
    s.run(8000);
    assert.strictEqual(s.logs.filter((l) => /woke from a sleep of/.test(l)).length, 2, ms + ' ms: ' + s.logs.join('\n'));
    assert.ok(!firstJobAfter(s, 5000), ms + ' ms: the readings are stale, no exit');
  });
});

test('the head unit wakes after the driver has buckled and switched on with the door ' +
  'shut: no new event, the seat stays Out', () => {
  const h = standingInPBuckled();
  outAndBackIn(h);
  h.sleep(25000, 600000, 5000);                       // wakes at 30 s
  h.at(26000, () => h.car.set({ beltDR: 1, cond: READY }, h.t));   // while the unit sleeps
  h.at(27000, () => h.car.set({ cond: DRIVING }, h.t));
  h.run(60000);
  assert.ok(h.car.jobs.every((j) => j.t < 9000), 'nothing moves');
  assert.strictEqual(h.status, 'out: buckle again');
});

test('return: a belts message with a bad CRC is no buckle', () => {
  const h = standingInPBuckled();
  outAndBackIn(h);
  // driver buckled (byte 2 f1), but byte 0 is not the CRC (the car's own sample has 60 there)
  h.at(25000, () => h.input({ kind: 'line', line: 'ev 0x3530 0x8001 61faf1e0f0f0aa' }));
  h.run(40000);
  assert.ok(h.car.jobs.every((j) => j.t < 9000), 'nothing moves after the exit');
});

test('remote start (bug 020): the car in standby, the engine run by remote start, doors shut: nothing moves; ' +
  'it runs, ends and runs again', () => {
  const h = standingInPBuckled();
  outAndBackIn(h);
  h.at(30000, () => h.car.set({ cond: 0x03 }, h.t));                    // standby: locked, nobody in
  h.at(40000, () => h.car.set({ remoteStart: true }, h.t));
  h.at(45000, () => h.car.set({ remoteStart: false }, h.t));
  h.at(48000, () => h.car.set({ remoteStart: true }, h.t));
  h.run(60000);
  assert.ok(h.car.jobs.every((j) => j.t < 9000), 'nothing moves after the exit');
  assert.deepStrictEqual(h.statuses.slice(-1), ['out']);
});

// The visit-4 remote start (fixtures/visit4-remote-start.tsv, its header has the timeline): the car's
// own signals replayed, the simulated car adding the seat and the speed (0 on subscribe, as the car sends it; the
// capture didn't subscribe to it).
const VISIT4 = { switchOff: 46674, sleep: 129000, sleptMs: 512000, remoteStart: 142045, unlocked: 339361,
  buckled: 383244, startedByDriver: 431970, end: 495000 };
function replayVisit4() {
  const rec = loadRecording(path.join(__dirname, 'fixtures', 'visit4-remote-start.tsv'));
  const h = new Harness({ wall0: rec.wall0,
    car: { quiet: ['cond', 'gear', 'brake', 'belt', 'door', 'remote'], car: { speedKmh: 0 } } });
  h.replay(rec.events);
  h.at(VISIT4.sleep, () => h.slept(VISIT4.sleptMs));
  return h;
}

test('remote start replayed (visit 4, bug 020): the seat goes out at the switch-off; through the sleep, the wake ' +
  'and the remote start (standby, engine running, doors shut) nothing moves until the driver, in with the door ' +
  'shut, buckles; then it returns', () => {
  const h = replayVisit4();
  h.run(VISIT4.switchOff - 1);
  const sat = h.seat();
  h.run(VISIT4.buckled - 1);
  const moves = h.car.jobs.filter((j) => j.t > VISIT4.switchOff);
  assert.ok(moves.length && moves[0].t - VISIT4.switchOff < 800, 'the exit at the switch-off');
  assert.ok(moves.every((j) => j.t < VISIT4.switchOff + 6000), 'nothing moves after the exit: ' +
    JSON.stringify(moves.filter((j) => j.t >= VISIT4.switchOff + 6000)));
  assert.strictEqual(h.status, 'out');
  h.run(VISIT4.end);
  const back = h.car.jobs.filter((j) => j.t >= VISIT4.buckled);
  assert.ok(back.length && back[0].t - VISIT4.buckled < 800, 'the return at the buckle');
  assert.ok(Math.abs(h.seat().SLV - sat.SLV) <= TOLERANCE, 'back to ' + sat.SLV + ': ' + h.seat().SLV);
  assert.ok(back.every((j) => j.t < VISIT4.buckled + 6000), 'the switch-on later moves nothing');
  assertMotorsStopped(h);
});

test('flash wear: over the replayed exit and return, the state is written exactly three times (P first seen, exit ' +
  'finished, return finished), never during a move', () => {
  const h = replayVisit4();
  h.run(VISIT4.end);
  assert.deepStrictEqual(h.persists.map((p) => Object.keys(p.value).sort().join()), ['automatic', 'automatic,out,sitting',
    'automatic']);
  assert.ok(h.persists[0].t < 1000, 'P seen in the first second: ' + h.persists[0].t);
  h.persists.slice(1).forEach((p) => {
    assert.deepStrictEqual(h.car.motorsAt(p.t), [], 'no motor runs at ' + p.t);
    // 7 s: the STOP's confirmation reads add about half a second to the move
    assert.ok(p.t > VISIT4.switchOff && p.t < VISIT4.switchOff + 7000 || p.t > VISIT4.buckled && p.t < VISIT4.buckled + 7000,
      'when a move finished: ' + p.t);
  });
});

// Visit 8's R (fixtures/visit8-lock-sleep.tsv, its header has the timeline): a short stop with a lock and a short
// sleep of the head unit; the car's own condition, gear, speed, parking brake, belts, doors, profile and seat
// switches replayed; the simulated car adds the seat and the remote-start value, sent once on subscribe (off) and not
// again after the wake, as the car did. The wall clock as the service saw it (the header): +53 s at its first event
// after the wake (a sleep: the boot clock jumps too), -1 s (-1.1 s in the capture) 0.34 s later (a step of the wall
// clock alone). Service 0.3.0 returned nothing here (neither a buckle through unknown belts nor a switch-on alone
// returned it).
const VISIT8R = { switchOff: 36019, asleep: 156000, wake: 157404, doorOpen: 190128, doorShut: 208362,
  beltsUnknown: 241602, buckled: 241805, switchOn: 242507, end: 249799 };
function replayVisit8R(keep) {
  const rec = loadRecording(path.join(__dirname, 'fixtures', 'visit8-lock-sleep.tsv'));
  const h = new Harness({ wall0: rec.wall0,
    car: { quiet: ['cond', 'gear', 'speed', 'brake', 'belt', 'door', 'profile', 'seat'], car: { speedKmh: 0 } } });
  h.replay(rec.events.filter(keep || (() => true)));
  h.at(VISIT8R.asleep, () => h.slept(53000));
  h.at(VISIT8R.wake + 340, () => { h.wallShift -= 1100; });   // the capture measured the step as -1.1 s
  return h;
}

test('visit 8 R replayed: out at the switch-off; after the lock, the sleep and the ' +
  'unlock, the buckle heard through the belts\' unknown (3) returns the seat; one wake, the -1 s is a step of the wall clock, ' +
  'the switch-on is no remote start, and the same profile across the sleep cancels nothing', () => {
  const h = replayVisit8R();
  h.run(VISIT8R.switchOff - 1);
  const sat = h.seat();
  h.run(VISIT8R.buckled - 1);
  const exit = h.car.jobs.filter((j) => j.t >= VISIT8R.switchOff);
  assert.ok(exit.length && exit[0].t - VISIT8R.switchOff < 800, 'the exit at the switch-off');
  assert.ok(exit.every((j) => j.t < VISIT8R.switchOff + 8000), 'nothing moves after the exit until the buckle');
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  h.run(VISIT8R.end);
  const back = h.car.jobs.filter((j) => j.t >= VISIT8R.buckled);
  assert.ok(back.length && back[0].t - VISIT8R.buckled < 800, 'the return at the buckle through unknown: ' +
    JSON.stringify(back[0]));
  assert.ok(Math.abs(h.seat().SLV - sat.SLV) <= TOLERANCE, 'back to ' + sat.SLV + ': ' + h.seat().SLV);
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.logs.filter((l) => /woke from a sleep/.test(l)).length, 1, h.logs.join('\n'));
  assert.ok(h.logs.some((l) => /the wall clock stepped -1 s \(no sleep\)/.test(l)), 'the -1 s is a step: ' + h.logs.join('\n'));
  assert.ok(!h.logs.some((l) => /remote start/.test(l)), h.logs.join('\n'));
  assert.ok(!h.logs.some((l) => /profile changed/.test(l)), h.logs.join('\n'));
  assertMotorsStopped(h);
});

test('visit 8 R replayed without the belts after the wake (the driver does not buckle): the switch-on alone ' +
  'returns the seat, not taken for a remote start', () => {
  const belt = Proto.EV.belt;
  const h = replayVisit8R((e) => !(e.t > VISIT8R.wake && e.line.indexOf(belt) === 3));
  h.run(VISIT8R.switchOn - 1);
  assert.ok(h.car.jobs.every((j) => j.t < VISIT8R.switchOff + 8000), 'nothing moves before the switch-on');
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  h.run(VISIT8R.end);
  const back = h.car.jobs.filter((j) => j.t >= VISIT8R.switchOn);
  assert.ok(back.length && back[0].t - VISIT8R.switchOn < 800, 'the return at the switch-on: ' + h.logs.join('\n'));
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'back to 33000: ' + h.seat().SLV);
  assert.ok(!h.logs.some((l) => /remote start/.test(l)), h.logs.join('\n'));
});

// Visit 8's G (fixtures/visit8-remote-start.tsv, its header has the timeline): a remote start of the locked, empty car,
// the driver getting in, buckling, then brake and start while the remote start is still reported active; the car's own
// condition, gear, parking brake, belts, doors and park functions replayed. The simulated car adds the seat and the
// speed (0 on subscribe). saved: the core's saved state; buckles false: the driver's belt stays 0.
const VISIT8G = { remoteStart: 6769, doorOpen: 56214, doorShut: 85595, buckled: 112385, switchOn: 119886, end: 124000 };
function replayVisit8G(opts) {
  const o = opts || {};
  const rec = loadRecording(path.join(__dirname, 'fixtures', 'visit8-remote-start.tsv'));
  const h = new Harness({ core: { saved: o.saved || { automatic: true } }, car: { seat: { SLV: o.saved ? SAT - 200 : SAT },
    car: { speedKmh: 0 }, quiet: ['cond', 'gear', 'brake', 'belt', 'door', 'remote'] } });
  h.replay(o.buckles === false ? withDriverBelt(rec.events, 0, () => true) : rec.events);
  return h;
}
const VISIT8G_OUT = { automatic: true, sitting: { SLV: SAT }, out: { SLV: SAT - 200 } };

test('visit 8 G replayed, the seat not out: the remote start moves nothing; as the driver opens the door to get in, in ' +
  'P and the belt 0, the seat moves out; the buckle during the remote start returns it, and brake and start ' +
  'move nothing more', () => {
  const h = replayVisit8G();
  h.run(VISIT8G.doorOpen - 1);
  assert.deepStrictEqual(h.car.jobs, [], 'nothing before the door opens: ' + h.logs.join('\n'));
  h.run(VISIT8G.buckled - 1);
  assertExitAt(h, VISIT8G.doorOpen, 'the entry');
  const out = h.car.jobs.length;
  h.run(VISIT8G.end);
  const back = h.car.jobs[out];
  assert.ok(back && back.t >= VISIT8G.buckled && back.t - VISIT8G.buckled < 800, 'the return at the buckle: ' + h.logs.join('\n'));
  assertAt(h, { SLV: SAT }, 'returned');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assertMotorsStopped(h);
});

test('visit 8 G replayed without the buckle: brake and start, the remote start still reported active, return the seat, ' +
  'whether it went out at the entry or was out before', () => {
  [undefined, VISIT8G_OUT].forEach((saved) => {
    const h = replayVisit8G({ saved: saved, buckles: false });
    h.run(VISIT8G.switchOn - 1);
    const before = h.car.jobs.length;
    if (saved) assert.strictEqual(before, 0, 'out before: nothing at the remote start or the entry: ' + h.logs.join('\n'));
    assertAt(h, { SLV: SAT - 200 }, 'out');
    h.run(VISIT8G.end + 5000);
    const back = h.car.jobs[before];
    assert.ok(back && back.t >= VISIT8G.switchOn && back.t - VISIT8G.switchOn < 800, 'the return at the switch-on: ' +
      h.logs.join('\n'));
    assertAt(h, { SLV: SAT }, 'returned');
    assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
    assertMotorsStopped(h);
  });
});

// Visit 9's E2 (fixtures/visit9-remote-start-clock.tsv, its header has the timeline): a short stop, a sleep, a remote
// start, the driver in with the door shut, a switch-on during the remote start, then later a buckle and a switch-off
// in P. The car's own condition, gear, parking brake, belts, doors and park functions replayed; the simulated car adds
// the seat and the speed (0 on subscribe and again at the wake, as the car sent it, and never while it stands). The
// wall clock as the service saw it (the header): -9 s and +8 s just before the sleep, +40 s at the wake, +0.4 s and
// +1.3 s after it. Only the +40 s is a sleep (the boot clock moves with it, SLEEP_MS); the others are steps of the wall
// clock alone. After the capture the simulated car plays the rest from the service's log.
const VISIT9 = { switchOff: 41628, asleep: 112490, wake: 139190, secondStep: 145880, remoteStart: 143924,
  switchOn: 285140, captureEnd: 485589, buckled: 570229, unbuckled: 707176, switchOffInP: 730322, end: 740000 };
// The sleep: the wall clock at the first event after the wake (+38.8 s against the monotonic one) less where the
// steps before it had left it (-0.9 s).
const VISIT9_SLEEP_MS = 38813 + 900;
function replayVisit9() {
  const rec = loadRecording(path.join(__dirname, 'fixtures', 'visit9-remote-start-clock.tsv'));
  const replayed = ['cond', 'gear', 'brake', 'belt', 'door', 'remote'];
  const h = new Harness({ wall0: rec.wall0, car: { quiet: replayed,
    car: { cond: DRIVING, gear: P, speedKmh: 0, brake: 1, beltDR: 0, doorDR: 0, remoteStart: false } } });
  h.replay(rec.events);
  h.at(105040, () => { h.wallShift = -9100; });   // seen at the doors' 105045 (on the car ~0.1 s later)
  h.at(105205, () => { h.wallShift = -900; });
  h.at(VISIT9.asleep, () => { h.car.sleep(h.t); h.slept(VISIT9_SLEEP_MS); });   // the wall clock at +38813
  h.at(VISIT9.wake, () => h.car.wake(h.t));
  h.at(142000, () => { h.wallShift = 39230; });
  h.at(VISIT9.secondStep, () => { h.wallShift = 40519; });
  // after the capture: the car as it was then (driving, P, the driver's belt open, the door shut), sending again
  h.at(VISIT9.captureEnd + 10, () => h.car.quiet(['cond', 'gear', 'brake', 'belt', 'door'], false));
  h.at(VISIT9.buckled, () => h.car.set({ beltDR: 1 }, h.t));
  h.at(591220, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(592538, () => h.car.set({ beltDR: 1 }, h.t));
  h.at(VISIT9.unbuckled, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(VISIT9.switchOffInP, () => h.car.set({ cond: ENDING }, h.t));
  h.at(VISIT9.switchOffInP + 246, () => h.car.set({ cond: RESIDING }, h.t));
  return h;
}

test('visit 9 E2 replayed: out at the switch-off; through the sleep, the remote start and the entry nothing moves; the ' +
  'switch-on during the remote start returns the seat; the buckle later moves nothing. One wake (the real sleep); ' +
  'the wall clock\'s steps, the +1.3 s 6 s after the wake too, keep the speed heard at the wake, which the car never ' +
  'sends again while it stands, so the switch-off in P that follows exits (on the car, with service 0.4.2, it did not)', () => {
  const h = replayVisit9();
  h.run(VISIT9.switchOff - 1);
  const sat = h.seat();
  h.run(VISIT9.switchOn - 1);
  const exit = h.car.jobs.filter((j) => j.t >= VISIT9.switchOff);
  assert.ok(exit.length && exit[0].t - VISIT9.switchOff < 800, 'the exit at the switch-off: ' + h.logs.join('\n'));
  assert.ok(exit.every((j) => j.t < VISIT9.switchOff + 8000), 'nothing moves after the exit until the switch-on');
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  const woke = h.logs.filter((l) => /woke from a sleep of/.test(l));
  assert.deepStrictEqual(woke.map((l) => /of (\d+) s/.exec(l)[1]), ['40'], h.logs.join('\n'));
  const stepped = h.logs.filter((l) => /the wall clock stepped/.test(l));
  assert.deepStrictEqual(stepped.map((l) => /stepped (-?\d+) s/.exec(l)[1]), ['-9', '8', '1'], h.logs.join('\n'));
  h.run(VISIT9.switchOffInP - 1);
  const back = h.car.jobs.filter((j) => j.t >= VISIT9.switchOn);
  assert.ok(back.length && back[0].t - VISIT9.switchOn < 800, 'the return at the switch-on: ' + h.logs.join('\n'));
  assert.ok(back.every((j) => j.t < VISIT9.switchOn + 8000), 'nothing moves at the buckles: ' + h.logs.join('\n'));
  assert.ok(Math.abs(h.seat().SLV - sat.SLV) <= TOLERANCE, 'back to ' + sat.SLV + ': ' + h.seat().SLV);
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.car.speedKmh, 0, 'the speed heard at the wake is kept');
  h.run(VISIT9.end);
  assert.ok(!h.logs.some((l) => /not standing/.test(l)), h.logs.join('\n'));
  const exitInP = h.car.jobs.filter((j) => j.t >= VISIT9.switchOffInP);
  assert.ok(exitInP.length && exitInP[0].t - VISIT9.switchOffInP < 800, 'the exit at the switch-off in P: ' +
    h.logs.slice(-10).join('\n'));
  assert.strictEqual(h.status, 'out', h.logs.slice(-10).join('\n'));
  assertMotorsStopped(h);
});

// The Fixed position of visit 10's drives, and where the driver sat (from the service's log, in the fixtures' headers).
const VISIT10_SAT = { SLV: 33088, SHV: 32713 };
const VISIT10_FIXED = { exitMode: 'fixed', exitPosition: { SLV: 32954, SHV: 32816 } };
function assertAt(h, want, what) {
  const at = h.seat();
  Object.keys(want).forEach((axis) => assert.ok(Math.abs(at[axis] - want[axis]) <= TOLERANCE,
    what + ': ' + axis + ' ' + at[axis] + ', not ' + want[axis] + '\n' + h.logs.slice(-12).join('\n')));
}

// Visit 10's W4 (fixtures/visit10-fold-return.tsv, its header has the timeline): the exit with the door open, the
// driver's backrest folded and raised while Out, the buckle right after the raise; the car's own signals replayed. The
// simulated car adds the seat, which the module drives as it did: fully forward, then back to where the driver sat
// before the exit, the height down with it to 4 counts short (when it came down is not recorded).
const VISIT10_RAISED = { SLV: 33088, SHV: 32709 };
const VISIT10W = { doorOpen: 40828, switchOff: 88197, folded: 98000, raised: 122000, buckled: 127765, lastMoved: 126595, beltsAgain: 150714,
  switchOn: 176214, end: 179100 };
test('visit 10 W4 replayed: unbuckled in P with the car on, out as the door opens, and the switch-off 47 s ' +
  'later moves nothing more; the buckle right after the module drove the ' +
  'seat back (to where the driver sat, not to Out) waits until its positions have been still for 2 s, then the ' +
  'return only corrects the height; the belts coming back through unknown and the switch-on later move nothing', () => {
  const rec = loadRecording(path.join(__dirname, 'fixtures', 'visit10-fold-return.tsv'));
  const h = new Harness({ core: AUTOMATIC, settings: VISIT10_FIXED, car: { seat: VISIT10_SAT,
    quiet: ['cond', 'gear', 'speed', 'brake', 'belt', 'door', 'interlock', 'checkControl'] } });
  h.replay(rec.events);
  h.at(VISIT10W.folded, () => h.car.driveTo('SLV', 33283, h.t));
  h.at(VISIT10W.raised, () => Object.keys(VISIT10_RAISED).forEach((axis) => h.car.driveTo(axis, VISIT10_RAISED[axis], h.t)));
  h.run(VISIT10W.doorOpen - 1);
  assert.deepStrictEqual(h.car.jobs, [], 'nothing moves at the unbuckling');
  h.run(VISIT10W.switchOff - 1);
  assert.ok(h.car.jobs.length && h.car.jobs[0].t - VISIT10W.doorOpen < 800, 'the exit as the door opens');
  assertAt(h, VISIT10_FIXED.exitPosition, 'out');
  const out = h.car.jobs.length;
  h.run(VISIT10W.folded - 1);
  assert.strictEqual(h.car.jobs.length, out, 'nothing more at the switch-off: ' + h.logs.join('\n'));
  assertAt(h, VISIT10_FIXED.exitPosition, 'still out');
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  h.run(VISIT10W.buckled);
  assert.ok(h.logs.some((l) => /^127765 driver buckled, door shut: waits for the seat module .*moved by itself/.test(l)),
    h.logs.join('\n'));
  assert.strictEqual(h.status, 'out', 'plain Out while it waits');
  h.run(VISIT10W.beltsAgain - 1);
  const back = jobsSent(h).filter((j) => j.t >= VISIT10W.folded);
  assert.ok(back.length && back[0].t >= VISIT10W.lastMoved + 2000 && back[0].t <= VISIT10W.lastMoved + 2000 + 800,
    'the return 2 s after the last position event: ' + JSON.stringify(back[0]));
  assert.ok(back.every((j) => j.axis === 'SHV'), 'fore-aft is already back: ' + JSON.stringify(back));
  assertAt(h, VISIT10_SAT, 'returned');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  const jobs = h.car.jobs.length;
  h.run(VISIT10W.end);
  assert.strictEqual(h.car.jobs.length, jobs, 'nothing moves after the return: ' + h.logs.join('\n'));
  assert.strictEqual(h.status, 'ready');
  assertMotorsStopped(h);
});

// Visit 10's Q (fixtures/visit10-belts-stop.tsv, its header has the timeline): the car stops sending the gear and the
// belts about 60 s after a switch-off, until something wakes it, here the driver switching on. The car's own signals
// replayed, with the seat restored as Out, as after an exit at the switch-off before the start.
const VISIT10Q = { beltsLast: 54083, beltsAgain: 100804, switchOn: 101251, end: 110000 };
function replayVisit10Q(beltBefore) {
  const rec = loadRecording(path.join(__dirname, 'fixtures', 'visit10-belts-stop.tsv'));
  // the driver's belt as the car sent it (f1 in byte 2, buckled), or unbuckled until the car stops sending
  const events = beltBefore === 0 ? withDriverBelt(rec.events, 0, (e) => e.t <= VISIT10Q.beltsLast) : rec.events;
  const h = new Harness({ core: { saved: { automatic: true, sitting: { SLV: 33000 }, out: { SLV: 32800 } } },
    car: { seat: { SLV: 32800 }, quiet: ['cond', 'gear', 'speed', 'brake', 'belt', 'door'] } });
  h.replay(events);
  return h;
}

test('visit 10 Q replayed (the car silent on the belts from 60 s after the switch-off): Out and already buckled, ' +
  'nothing moves while they are silent nor when they come back through unknown; the switch-on returns the seat', () => {
  const h = replayVisit10Q();
  h.run(VISIT10Q.switchOn - 1);
  assert.deepStrictEqual(h.car.jobs, [], 'nothing moves before the switch-on: ' + h.logs.join('\n'));
  h.run(VISIT10Q.end);
  const back = h.car.jobs[0];
  assert.ok(back && back.t >= VISIT10Q.switchOn && back.t - VISIT10Q.switchOn < 800, 'the return at the switch-on: ' +
    JSON.stringify(back) + '\n' + h.logs.join('\n'));
  assertAt(h, { SLV: 33000 }, 'returned');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assertMotorsStopped(h);
});

test('visit 10 Q replayed with the driver unbuckled until the belts go silent: a buckle in the silence is not ' +
  'heard, and one first seen 47 s after the last "unbuckled" is no new buckle; the switch-on returns the seat', () => {
  const h = replayVisit10Q(0);
  h.run(VISIT10Q.beltsLast);
  assert.strictEqual(h.state.car.beltDR, 0, 'heard unbuckled before the silence');
  h.run(VISIT10Q.switchOn - 1);
  assert.strictEqual(h.state.car.beltDR, 1, 'heard buckled after it');
  assert.deepStrictEqual(h.car.jobs, [], 'nothing moves before the switch-on: ' + h.logs.join('\n'));
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  h.run(VISIT10Q.end);
  assert.ok(h.car.jobs[0] && h.car.jobs[0].t - VISIT10Q.switchOn < 800, JSON.stringify(h.car.jobs[0]));
  assertAt(h, { SLV: 33000 }, 'returned');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assertMotorsStopped(h);
});

// Visit 10's E (fixtures/visit10-remote-start.tsv, its header has the timeline): a stop with a lock and a sleep, a
// remote start, the entry and the buckle, brake and start, then a switch-off in P and a switch-on; the car's own
// condition, gear, parking brake, belts, doors and park functions replayed. The simulated car adds the seat and the
// speed (0 on subscribe and at the wake, never while it stands).
const VISIT10E = { switchOff: 50517, asleep: 140000, sleptMs: 44681, wake: 163726, buckled: 381367, started: 384668,
  switchOffAgain: 449757, switchOnAgain: 457537, end: 470000 };
test('visit 10 E replayed: out at the switch-off; the car\'s short wake, the sleep, the remote start and the entry ' +
  'move nothing; the buckle during the remote start returns the seat; standing since, the switch-off in P that ' +
  'follows exits and the switch-on returns it. One wake', () => {
  const rec = loadRecording(path.join(__dirname, 'fixtures', 'visit10-remote-start.tsv'));
  const h = new Harness({ core: AUTOMATIC, settings: VISIT10_FIXED, car: { seat: VISIT10_SAT, car: { speedKmh: 0 },
    quiet: ['cond', 'gear', 'brake', 'belt', 'door', 'remote'] } });
  h.replay(rec.events);
  h.at(VISIT10E.asleep, () => { h.car.sleep(h.t); h.slept(VISIT10E.sleptMs); });
  h.at(VISIT10E.wake, () => h.car.wake(h.t));
  const jobs = (from, to) => h.car.jobs.filter((j) => j.t >= from && j.t < to);
  const startsAt = (t, what) => {
    const first = h.car.jobs.filter((j) => j.t >= t)[0];
    assert.ok(first && first.t - t < 800, what + ': ' + JSON.stringify(first) + '\n' + h.logs.slice(-12).join('\n'));
  };
  h.run(VISIT10E.buckled - 1);
  assert.deepStrictEqual(jobs(0, VISIT10E.switchOff), [], 'nothing before the switch-off');
  startsAt(VISIT10E.switchOff, 'the exit at the switch-off');
  assert.deepStrictEqual(jobs(VISIT10E.switchOff + 8000, VISIT10E.buckled), [], 'nothing moves after the exit until the buckle');
  assertAt(h, VISIT10_FIXED.exitPosition, 'out');
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  h.run(VISIT10E.switchOffAgain - 1);
  startsAt(VISIT10E.buckled, 'the return at the buckle');
  assertAt(h, VISIT10_SAT, 'returned at the buckle');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  h.run(VISIT10E.switchOnAgain - 1);
  startsAt(VISIT10E.switchOffAgain, 'the exit at the switch-off after the remote start');
  assertAt(h, VISIT10_FIXED.exitPosition, 'out again');
  h.run(VISIT10E.end);
  startsAt(VISIT10E.switchOnAgain, 'the return at the switch-on');
  assertAt(h, VISIT10_SAT, 'returned at the switch-on');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.deepStrictEqual(h.logs.filter((l) => /woke from a sleep/.test(l)).map((l) => /of (\d+) s/.exec(l)[1]), ['45'],
    h.logs.join('\n'));
  assert.ok(!h.logs.some((l) => /not standing|clock stepped/.test(l)), h.logs.join('\n'));
  assertMotorsStopped(h);
});

// Visit 11's D: the exit on unbuckling with the door open, the car on in P throughout. The first motor job sent at or
// after `from`, which must come within a job's round trips of it.
const VISIT11_SIGNALS = ['cond', 'gear', 'speed', 'brake', 'belt', 'door'];
function assertStartsAt(h, from, what) {
  const first = jobsSent(h).filter((j) => j.t >= from)[0];
  assert.ok(first && first.t - from < 800, what + ' at ' + from + ': ' + JSON.stringify(first) + '\n' + h.logs.join('\n'));
}
function assertNoJobs(h, from, to, what) {
  assert.deepStrictEqual(jobsSent(h).filter((j) => j.t >= from && j.t < to), [], what + ': ' + h.logs.join('\n'));
}

// Visit 11's D4 and D5 (fixtures/visit11-buckle-in-exit.tsv, its header has the timeline); the simulated car adds the
// seat and its positions.
const VISIT11B = { doorOpen: 9907, buckled: 11976, doorShut: 21967, doorOpenAgain: 43789, buckledAgain: 49574,
  unbuckled: 56976, shutFromOutside: 73789, buckledInside: 96256, end: 105000 };
test('visit 11 D4 and D5 replayed: the driver\'s buckle stops the exit and the seat returns only once the door shuts; ' +
  'after the next exit the driver buckles, unbuckles, gets out and shuts the door from outside: the seat stays out ' +
  'until the buckle inside', () => {
  const sat = { SLV: 33079, SHV: 32719 };
  const h = new Harness({ core: AUTOMATIC, settings: VISIT10_FIXED, car: { seat: sat, quiet: VISIT11_SIGNALS } });
  h.replay(loadRecording(path.join(__dirname, 'fixtures', 'visit11-buckle-in-exit.tsv')).events);
  h.run(VISIT11B.doorShut - 1);
  assertNoJobs(h, 0, VISIT11B.doorOpen, 'nothing before the door opens');
  assertStartsAt(h, VISIT11B.doorOpen, 'the exit');
  assertNoJobs(h, VISIT11B.buckled + 300, VISIT11B.doorShut, 'nothing after the buckle while the door is open');
  assert.ok(h.seat().SLV > VISIT10_FIXED.exitPosition.SLV + 2 * TOLERANCE, 'stopped on the way: ' + h.seat().SLV);
  assert.strictEqual(h.status, 'out: returns when the door shuts');
  h.run(VISIT11B.doorOpenAgain - 1);
  assertStartsAt(h, VISIT11B.doorShut, 'the return');
  assertAt(h, sat, 'returned');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  h.run(VISIT11B.unbuckled - 1);
  assertStartsAt(h, VISIT11B.doorOpenAgain, 'the second exit');
  assert.strictEqual(h.status, 'out: returns when the door shuts', 'buckled with the door open');
  h.run(VISIT11B.buckledInside - 1);
  assert.strictEqual(h.status, 'out', 'the return no longer waits once unbuckled');
  assertNoJobs(h, VISIT11B.buckledAgain + 300, VISIT11B.buckledInside, 'the door shut from outside moves nothing');
  h.run(VISIT11B.end);
  assertStartsAt(h, VISIT11B.buckledInside, 'the last return');
  assertAt(h, sat, 'returned to where the driver sat first');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assertMotorsStopped(h);
});

// Visit 11's D9 (fixtures/visit11-fold-ready.tsv, its header has the timeline); the car's own positions are replayed and
// the simulated car's seat is driven as the module drove it.
const VISIT11F = { doorOpen: 8381, unbuckled: 36488, foldedAgain: 44690, forward: 46100, raised: 53990, back: 54200,
  buckled: 67491, end: 75000 };
test('visit 11 D9 replayed: unbuckled with the door open and the backrest folded, the seat not out: no exit, neither ' +
  'then nor at the raise, the next fold and raise; the module\'s own drives and the buckle move nothing more', () => {
  const sat = { SLV: 33087, SHV: 32711 };
  const h = new Harness({ core: AUTOMATIC, settings: VISIT10_FIXED,
    car: { seat: sat, quiet: VISIT11_SIGNALS.concat(['interlock', 'checkControl']) } });
  h.replay(loadRecording(path.join(__dirname, 'fixtures', 'visit11-fold-ready.tsv')).events);
  h.at(VISIT11F.forward, () => h.car.driveTo('SLV', 33283, h.t));
  h.at(VISIT11F.back, () => h.car.driveTo('SLV', sat.SLV, h.t));
  h.run(VISIT11F.foldedAgain);
  assert.ok(h.logs.some((l) => /unbuckled with the door open in P, the backrest is folded: no exit$/.test(l)),
    h.logs.join('\n'));
  h.run(VISIT11F.end);
  assert.deepStrictEqual(jobsSent(h), [], h.logs.join('\n'));
  assertAt(h, sat, 'where the module put it back');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
});

// Visit 11's D10 (fixtures/visit11-profile-exit.tsv, its header has the timeline); the car's own positions are replayed
// and the simulated car's seat is driven to the other profile's place as the module drove it.
const VISIT11P = { profile: 25791, doorOpen: 26309, lastMoved: 26597, buckled: 43216, end: 55500 };
test('visit 11 D10 replayed: the door opened just after a profile change: the exit waits until the seat has been still ' +
  'for 2 s, and the buckle returns it to the new profile\'s place, not to the one before', () => {
  const guest = { SLV: 33240, SHV: 32742 };
  const h = new Harness({ core: AUTOMATIC, settings: VISIT10_FIXED, car: { seat: { SLV: 33218, SHV: 32711 },
    quiet: VISIT11_SIGNALS.concat(['interlock', 'checkControl', 'profile']) } });
  h.replay(loadRecording(path.join(__dirname, 'fixtures', 'visit11-profile-exit.tsv')).events);
  h.at(VISIT11P.profile + 200, () => Object.keys(guest).forEach((axis) => h.car.driveTo(axis, guest[axis], h.t)));
  h.run(VISIT11P.buckled - 1);
  assert.ok(h.logs.indexOf(VISIT11P.doorOpen +
    ' unbuckled with the door open in P: the exit waits for the seat module to stop moving the seat') >= 0, h.logs.join('\n'));
  assertNoJobs(h, 0, VISIT11P.lastMoved + 2000, 'nothing until the seat has been still for 2 s');
  assertStartsAt(h, VISIT11P.lastMoved + 2000, 'the exit');
  assertAt(h, VISIT10_FIXED.exitPosition, 'out');
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  h.run(VISIT11P.end);
  assertStartsAt(h, VISIT11P.buckled, 'the return');
  assertAt(h, guest, 'returned');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assertMotorsStopped(h);
});

// Visit 12: the settings of its visit ("Disabled with rear passengers" off: its log read's rear-left belt reads
// buckled), with the Fixed position of the log read's days, and every signal its fixtures replay (the simulated car
// adds the seat).
const VISIT12_FIXED = { exitMode: 'fixed', exitPosition: { SLV: 32885, SHV: 32885 }, rearBlock: false };
const VISIT12_LOG_FIXED = { exitMode: 'fixed', exitPosition: { SLV: 32845, SHV: 32913 }, rearBlock: false };
const VISIT12_QUIET = ['cond', 'gear', 'speed', 'brake', 'belt', 'door', 'interlock', 'profile', 'checkControl',
  'remote', 'seat'];
function visit12(file) { return loadRecording(path.join(__dirname, 'fixtures', file)).events; }

// A fixture cut from the decision log has only the changes of each signal, but the car repeats the gear about every
// 500 ms and standing needs a P heard within 2 s: its events with a P added every 500 ms after a gear line while the
// gear is P and the car is not in standby (condition 3), up to end.
function withGearRepeats(events, end) {
  const out = [];
  let inP = false, standby = false, last = null;
  const fill = (until) => {
    if (!inP || standby) return;
    for (let t = last + 500; t < until; t += 500) { out.push({ t: t, line: 'ev ' + Proto.EV.gear + ' 03' }); last = t; }
  };
  events.forEach((e) => {
    fill(e.t);
    out.push(e);
    const w = e.line.split(' ');
    if (w[1] + ' ' + w[2] === Proto.EV.gear) { inP = parseInt(w[3], 16) === P; last = e.t; }
    if (w[1] + ' ' + w[2] === Proto.EV.cond) {
      const was = standby;
      standby = Proto.bytes(w[3])[5] === 3;
      if (was && !standby) last = e.t;
    }
  });
  fill(end);
  return out;
}

// Visit 12's M4 (fixtures/visit12-long-car-move.tsv, its header has the timeline); the car's own positions are replayed
// and the simulated car's seat is driven back to the user's own place as the module drove it.
const VISIT12M = { firstMoved: 6054, doorOpen: 6211, lastMoved: 9055, doorShut: 22096, buckled: 26996, end: 35800 };
test('visit 12 M4 replayed: the door opened 1.1 s into the car\'s 4 s move back to the user\'s profile\'s place: the ' +
  'exit waits until the seat has been still for 2 s, starts from where the car\'s move ended, and the buckle returns ' +
  'it there', () => {
  const own = { SLV: 33089, SHV: 32731 };
  const h = new Harness({ core: AUTOMATIC, settings: VISIT12_FIXED,
    car: { seat: { SLV: 33253, SHV: own.SHV }, quiet: VISIT12_QUIET } });
  h.replay(visit12('visit12-long-car-move.tsv'));
  h.at(VISIT12M.firstMoved, () => h.car.driveTo('SLV', own.SLV, h.t));
  h.run(VISIT12M.buckled - 1);
  assert.ok(h.logs.indexOf(VISIT12M.doorOpen +
    ' unbuckled with the door open in P: the exit waits for the seat module to stop moving the seat') >= 0, h.logs.join('\n'));
  assertNoJobs(h, 0, VISIT12M.lastMoved + 2000, 'nothing until the seat has been still for 2 s');
  assertStartsAt(h, VISIT12M.lastMoved + 2000, 'the exit');
  assert.ok(h.logs.some((l) => /^\d+ unbuckled with the door open in P for 4\.8 s: exit$/.test(l)), h.logs.join('\n'));
  assertAt(h, VISIT12_FIXED.exitPosition, 'out');
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  h.run(VISIT12M.end);
  assertStartsAt(h, VISIT12M.buckled, 'the return');
  assertAt(h, own, 'returned to where the car\'s move ended');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assertMotorsStopped(h);
});

// Visit 12's log read, a guest's cycle (fixtures/visit12-guest-stopped-return.tsv, cut from the decision log, its
// header has the timeline): the core starts Out, saved on profile 0; the simulated car's seat is driven as the module
// drove it (to the guest's place after the profile change, forward with the guest's switch while Out).
const VISIT12G = { profile: 6501, carMoved: 6666, doorOpen: 30048, outAgain: 46969, pressed: 56794, switched: 57910,
  released: 60514, buckled: 70052, drive: 522103, inP: 1346046, switchOff: 1364905, end: 1383000 };
test('visit 12 log read, a guest: a profile change while Out cancels the return; the exit at the guest\'s ' +
  'unbuckling; the guest\'s switch while Out moves the seat 70 counts, so it is ready once let go; their buckle ' +
  'returns nothing, and their switch-off after the drive exits from their place', () => {
  const guest = { SLV: 33240, SHV: 32744 };
  const saved = { automatic: true, sitting: { SLV: 33087, SHV: 32731 }, out: { SLV: 32850, SHV: 32907 }, profile: 0 };
  const h = new Harness({ core: { saved: saved }, settings: VISIT12_LOG_FIXED,
    car: { seat: saved.out, quiet: VISIT12_QUIET } });
  h.replay(withGearRepeats(visit12('visit12-guest-stopped-return.tsv'), VISIT12G.end));
  h.at(VISIT12G.carMoved, () => Object.keys(guest).forEach((axis) => h.car.driveTo(axis, guest[axis], h.t)));
  h.at(VISIT12G.switched, () => h.car.driveTo('SLV', 32917, h.t));
  h.run(VISIT12G.profile - 1);
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  h.run(VISIT12G.doorOpen - 1);
  assert.ok(h.logs.some((l) => /^6501 driver profile changed \(0 -> 10\): the return is cancelled/.test(l)), h.logs.join('\n'));
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assertNoJobs(h, 0, VISIT12G.doorOpen, 'the car\'s own move moves nothing of ours');
  h.run(VISIT12G.buckled - 1);
  assert.ok(h.logs.indexOf(VISIT12G.doorOpen + ' unbuckled with the door open in P: exit') >= 0, h.logs.join('\n'));
  assertStartsAt(h, VISIT12G.doorOpen, 'the exit');
  assert.ok(h.logs.indexOf(VISIT12G.outAgain + ' unbuckled with the door open in P, the seat out: no exit') >= 0,
    h.logs.join('\n'));
  assertNoJobs(h, VISIT12G.doorOpen + 13000, VISIT12G.buckled, 'nothing at the next door or the guest\'s switch');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  const reads = positionReads(h, VISIT12G.pressed);
  assert.strictEqual(reads.length, 1, 'one read, after the last release: ' + h.logs.join('\n'));
  assert.ok(reads[0].t >= VISIT12G.released, 'the read comes after the release: ' + reads[0].t);
  assert.ok(h.logs.some((l) => ADJUSTED.test(l) && +l.split(' ')[0] < VISIT12G.buckled), h.logs.join('\n'));
  h.run(VISIT12G.drive - 1);
  assertNoJobs(h, VISIT12G.buckled, VISIT12G.drive, 'the guest\'s buckle returns nothing');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  h.run(VISIT12G.switchOff - 1);
  assert.strictEqual(h.status, 'ready', 'ready through the drive: ' + h.logs.slice(-12).join('\n'));
  h.run(VISIT12G.end);
  assert.ok(h.logs.indexOf(VISIT12G.switchOff + ' switched off while standing: exit') >= 0, h.logs.join('\n'));
  assertStartsAt(h, VISIT12G.switchOff, 'the exit');
  assertAt(h, VISIT12_LOG_FIXED.exitPosition, 'out');
  const sat = h.persists[h.persists.length - 1].value.sitting;
  assert.ok(Math.abs(sat.SLV - 32917) <= 2, 'the guest\'s place is the sitting position: ' + JSON.stringify(sat));
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
});

// Visit 12's log read, switched off from D (fixtures/visit12-switch-off-from-d.tsv, cut from the decision log, its
// header has the timeline). Today's behaviour, the red case of the fix that is to exit at the switch-off when P comes
// just after it: the first switch-off moves nothing, the second does.
const VISIT12D = { switchOff: 22787, inP: 23092, switchOffAgain: 48457, end: 57000 };
test('visit 12 log read: switched off from D with P 0.3 s after it: not standing, no exit (today\'s behaviour); ' +
  'the switch-on and off 26 s later exits', () => {
  const h = new Harness({ core: AUTOMATIC, settings: VISIT12_FIXED,
    car: { seat: { SLV: 33085, SHV: 32732 }, quiet: VISIT12_QUIET } });
  h.replay(withGearRepeats(visit12('visit12-switch-off-from-d.tsv'), VISIT12D.end));
  h.run(VISIT12D.switchOffAgain - 1);
  assert.ok(h.logs.indexOf(VISIT12D.switchOff + ' switched off, not standing: no exit') >= 0, h.logs.join('\n'));
  assert.deepStrictEqual(h.car.jobs, [], 'nothing moves, nor when P comes: ' + h.logs.join('\n'));
  h.run(VISIT12D.end);
  assert.ok(h.logs.indexOf(VISIT12D.switchOffAgain + ' switched off while standing: exit') >= 0, h.logs.join('\n'));
  assertStartsAt(h, VISIT12D.switchOffAgain, 'the exit');
  assertAt(h, VISIT12_FIXED.exitPosition, 'out');
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  assertMotorsStopped(h);
});

// Visit 12's log read, the fold while Out with the car off (fixtures/visit12-fold-out-car-off.tsv, cut from the
// decision log, its header has the timeline): the core starts Out. On the car it woke there, with the seat already
// back at its sitting place from an earlier fold; a start reads the seat's position first, so the simulated seat starts
// at its out position and is put back as that fold did, before the first fold here. Then it is driven forward and back
// as the module drove it, twice.
const VISIT12F = { putBack: 1000, folds: [[9700, 61700], [81700, 97700]], buckled: 112536, end: 114500 };
test('visit 12 log read: the driver\'s backrest folded and raised twice while Out with the car off (no fold ' +
  'message): nothing moves against the module\'s drives, and the buckle 10 s after its last drive back returns at ' +
  'once, with nothing left to move', () => {
  const sat = { SLV: 33087, SHV: 32731 };
  const saved = { automatic: true, sitting: { SLV: 33086, SHV: 32732 }, out: { SLV: 32852, SHV: 32905 }, profile: 0 };
  const h = new Harness({ core: { saved: saved }, settings: VISIT12_LOG_FIXED,
    car: { seat: saved.out, quiet: VISIT12_QUIET } });
  h.replay(withGearRepeats(visit12('visit12-fold-out-car-off.tsv'), VISIT12F.end));
  h.at(VISIT12F.putBack, () => Object.keys(sat).forEach((axis) => h.car.driveTo(axis, sat[axis], h.t)));
  VISIT12F.folds.forEach((f) => {
    h.at(f[0], () => h.car.driveTo('SLV', 33283, h.t));
    h.at(f[1], () => h.car.driveTo('SLV', sat.SLV, h.t));
  });
  h.run(VISIT12F.buckled - 1);
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  h.run(VISIT12F.end);
  assert.ok(h.logs.indexOf(VISIT12F.buckled + ' driver buckled, door shut: return') >= 0, h.logs.join('\n'));
  const returned = h.logs.filter((l) => / returned$/.test(l))[0];
  assert.ok(returned && +returned.split(' ')[0] - VISIT12F.buckled < 1000, 'returned at once: ' + h.logs.join('\n'));
  assert.deepStrictEqual(jobsSent(h), [], 'no motor job: ' + h.logs.join('\n'));
  assertAt(h, sat, 'where the module put it');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
});

// Visit 7's P (fixtures/visit7-profile-change.tsv, its header has the timeline): four profile changes on the screen,
// the car on in P; the car's own condition, gear, speed, parking brake, doors and profile number replayed; the
// simulated car adds the seat and the belts (the driver buckled). Easy exit was unticked there, so the core starts
// Out from a saved state with profile 0, as after an exit on the user's profile; after the replay the driver
// unbuckles and buckles.
const VISIT7 = { guest: 117062, back: 156041, guestAgain: 208048, backAgain: 238041, end: 244851 };
function replayVisit7(until, opts) {
  const o = opts || {};
  const rec = loadRecording(path.join(__dirname, 'fixtures', 'visit7-profile-change.tsv'));
  const saved = { automatic: true, sitting: { SLV: 33000 }, out: { SLV: 32800 }, profile: 0 };
  const h = new Harness({ core: { saved: saved }, settings: o.settings,
    car: { quiet: ['cond', 'gear', 'speed', 'brake', 'door', 'profile'], seat: { SLV: 32800 }, car: { beltDR: 1 } } });
  h.replay(rec.events.filter((e) => e.t <= until && (o.keep || (() => true))(e)));
  h.at(until + 2000, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(until + 3000, () => h.car.set({ beltDR: 1 }, h.t));
  return h;
}

test('visit 7 P replayed: Out on profile 0, the car changes to the guest and back; the buckle ' +
  'after it moves nothing, the sitting position is dropped', () => {
  const until = VISIT7.back + 5000;
  const h = replayVisit7(until);
  h.run(until + 20000);
  assert.deepStrictEqual(h.car.jobs, [], 'no motor job');
  assert.ok(h.logs.some((l) => /driver profile changed \(0 -> 10/.test(l)), h.logs.join('\n'));
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.sitting, null);
  assert.deepStrictEqual(h.persists[h.persists.length - 1].value, { automatic: true }, 'dropped from the saved state');
});

test('visit 7 P replayed in full (two changes away and back): no return; the same replay without the profile ' +
  'changes returns the seat at the buckle', () => {
  const h = replayVisit7(VISIT7.end);
  h.run(VISIT7.end + 20000);
  assert.deepStrictEqual(h.car.jobs, [], 'no motor job');
  assert.strictEqual(h.state.sitting, null);
  const profile = Proto.EV.profile;
  const c = replayVisit7(VISIT7.end, { keep: (e) => e.t < 1000 || e.line.indexOf(profile) !== 3 });
  c.run(VISIT7.end + 20000);
  const back = c.car.jobs.filter((j) => j.t >= VISIT7.end + 3000);
  assert.ok(back.length && back[0].t - (VISIT7.end + 3000) < 800, 'the control returns at the buckle: ' + c.logs.join('\n'));
  assert.ok(Math.abs(c.seat().SLV - 33000) <= TOLERANCE, 'back to 33000: ' + c.seat().SLV);
});

// Visit 7 P with easy exit switched off (the helper stopped) before the first profile change and on again after the
// last: the profile changes never reach the core. With `moved`, the car moves the seat at each profile recall, to the
// guest's place and back to the user's own.
function replayVisit7OffOn(moved) {
  const off = VISIT7.guest - 1000;
  const on = VISIT7.backAgain + 6000;   // the last recall has settled; the recording's last door event comes after it
  const profile = Proto.EV.profile;
  const h = replayVisit7(VISIT7.end, {
    keep: (e) => e.t < off || e.t > on || e.line.indexOf(profile) !== 3
  });
  h.at(off, () => {
    h.settings({ enabled: false });
    h.input({ kind: 'helper', up: false });
  });
  if (moved) {
    h.at(VISIT7.guest, () => h.car.driveTo('SLV', 33300, h.t));
    h.at(VISIT7.back, () => h.car.driveTo('SLV', 33000, h.t));
    h.at(VISIT7.guestAgain, () => h.car.driveTo('SLV', 33300, h.t));
    h.at(VISIT7.backAgain, () => h.car.driveTo('SLV', 33000, h.t));
  }
  h.at(on, () => h.settings({ enabled: true }));
  h.at(on + 100, () => h.input({ kind: 'helper', up: true }));
  return h;
}

test('visit 7 P replayed with easy exit off and on across the profile changes: the car moved the seat by profile ' +
  'recall, so it is not at its out position and the sitting position is dropped, no motor job; with the seat left ' +
  'still Out is kept and the buckle returns it to 33000', () => {
  const off = VISIT7.guest - 1000;
  const moved = replayVisit7OffOn(true);
  moved.run(VISIT7.end + 20000);
  assert.deepStrictEqual(moved.car.jobs.filter((j) => j.t >= off), [], 'no motor job after easy exit is off');
  assert.ok(moved.logs.some((l) => /not at its out position/.test(l)), moved.logs.join('\n'));
  assert.strictEqual(moved.state.sitting, null);
  assert.strictEqual(moved.status, 'ready', moved.logs.join('\n'));
  assert.deepStrictEqual(moved.persists[moved.persists.length - 1].value, { automatic: true }, 'dropped from the saved state');
  const kept = replayVisit7OffOn(false);
  kept.run(VISIT7.end + 1500);
  assert.ok(kept.logs.some((l) => /still at its out position: Out kept/.test(l)), kept.logs.join('\n'));
  assert.strictEqual(kept.status, 'out', kept.logs.join('\n'));
  kept.run(VISIT7.end + 20000);
  assert.ok(Math.abs(kept.seat().SLV - 33000) <= TOLERANCE, 'returned to 33000: ' + kept.seat().SLV);
  assert.strictEqual(kept.status, 'ready', kept.logs.join('\n'));
});

// Visit 8's K (fixtures/visit8-switch-values.tsv, its header has the timeline): every press of both seats' switches
// as the car sent it, each with its own release after the time it was held. Each press is replayed into a running
// move of its own seat: the driver's exit and return, the passenger's exit.
function switchPresses() {
  const ev = loadRecording(path.join(__dirname, 'fixtures', 'visit8-switch-values.tsv')).events;
  const released = (line) => /^ev \S+ \S+ 0{20}0101010101$/.test(line);
  return ev.map((e, i) => {
    if (released(e.line)) return null;
    const key = e.line.split(' ').slice(1, 3).join(' ');
    const rel = ev.slice(i + 1).filter((x) => x.line.indexOf(key) === 3)[0];
    return { seat: key === Proto.EV.seatPS ? 'passenger' : 'driver', press: e.line, release: rel.line,
      held: rel.t - e.t, memory: /^ev 0xb512 0x8017 0{18}0[12]/.test(e.line) };
  }).filter((p) => p);
}

test('visit 8 K replayed: every switch value the car sent, each held as long as it was, stops a ' +
  'running move of its own seat at once: the driver\'s exit and return, the passenger\'s exit', () => {
  const presses = switchPresses();
  assert.strictEqual(presses.length, 22, 'the fixture\'s presses: 12 driver, 10 passenger');
  presses.forEach((p) => {
    const what = p.seat + ' ' + p.press.split(' ')[3] + ' held ' + p.held + ' ms';
    const moves = p.seat === 'driver' ? ['exit', 'return'] : ['exit'];
    moves.forEach((move) => {
      let h;
      let at;
      if (p.seat === 'passenger') {
        h = passengerHarness();
        h.run(1000);
        h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
        at = 2300;
      } else if (move === 'exit') {
        h = standingInP();
        switchOffAt(h, 1000);
        at = 1800;
      } else {
        h = outReady();
        h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
        at = 26500;
      }
      h.replay([{ t: at, line: p.press }, { t: at + p.held, line: p.release }]);
      h.run(at + p.held + 12000);
      const stop = stopAfter(h, at);
      assert.ok(stop && stop.t - at <= 300, what + ', ' + move + ': STOP at once (' + (stop && stop.t - at) + ' ms)');
      const log = p.seat === 'passenger' ? /^\d+ passenger: the seat switch: stop/ : /^\d+ the seat switch: stop/;
      assert.ok(h.logs.some((l) => log.test(l)), what + ', ' + move + ': ' + h.logs.join('\n'));
      assert.ok(jobsSent(h).every((j) => j.t <= at), what + ', ' + move + ': no motor job after the press');
      if (p.seat === 'passenger') assert.strictEqual(h.seat('driver').SLV, 33000, what + ': driver untouched');
      if (p.seat === 'driver' && !p.memory && move === 'exit') {
        assert.strictEqual(h.status, 'out', what + ', ' + move + ': ' + h.logs.join('\n'));
        assert.strictEqual(h.state.sitting.SLV, 33000, what + ', ' + move + ': sitting kept');
      }
      if (p.seat === 'driver' && move === 'return') {
        assert.strictEqual(h.status, 'ready', what + ', ' + move + ': ready where it stopped: ' + h.logs.join('\n'));
        assert.strictEqual(h.state.sitting, null, what + ', ' + move + ': sitting dropped');
      }
      assertMotorsStopped(h);
    });
  });
});

test('restart while out: the saved state restores Out without moving the seat, even ' +
  'with the driver buckled, the door shut and the car on; the next buckle returns it', () => {
  const saved = { automatic: true, sitting: { SLV: 33000 }, out: { SLV: 32900 } };
  const h = new Harness({ core: { saved: saved },
    car: { seat: { SLV: 32900 }, car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0 } } });
  h.run(20000);
  assert.deepStrictEqual(h.car.jobs, [], 'nothing moves by itself');
  assert.strictEqual(h.status, 'out: buckle again');
  assert.deepStrictEqual(h.statuses, ['out', 'out']);
  assert.deepStrictEqual(h.persists, []);
  h.at(21000, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(22000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(35000);
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned: ' + h.seat().SLV);
  assert.deepStrictEqual(h.persists.map((p) => p.value), [{ automatic: true }], 'cleared when the return finished ' +
    '(the gearbox memory stays)');
});

// --- the Out hint "buckle again" ----------------------------------------------------------------------------------

const BUCKLE_AGAIN = 'out: buckle again';
const OUT_SAVED = { automatic: true, sitting: { SLV: 33000 }, out: { SLV: 32900 } };

// The service starts with a saved Out state, the car on, the driver buckled, the door shut, standing in P.
function outHintHarness(sim) {
  const car = Object.assign({ seat: { SLV: 32900 },
    car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0, beltPS: 0, doorPS: 0 } }, sim);
  return new Harness({ core: { saved: OUT_SAVED }, car: car });
}

// The service starts with a saved passenger Out state, the car off, the passenger buckled with the door shut.
function outPassengerHintHarness(sim) {
  const saved = { automatic: true, passenger: { sitting: { SLV: 33000 }, out: { SLV: 32800 } } };
  const car = Object.assign({ seat: { SLV: 33000 },
    car: { cond: RESIDING, gear: P, speedKmh: 0, beltPS: 1, doorPS: 0, beltDR: 0, doorDR: 1, occPS: 3 } }, sim);
  return new Harness({ core: { saved: saved }, settings: { enabled: true, passenger: { enabled: true } }, car: car });
}

test('service start with saved Out while buckled, car on, door shut, in P shows the ' +
  'buckle-again hint, moves nothing and writes nothing; unbuckling and buckling returns the seat and drops the hint', () => {
  const h = outHintHarness();
  h.run(20000);
  assert.strictEqual(h.status, BUCKLE_AGAIN);
  assert.deepStrictEqual(h.car.jobs, [], 'nothing moves by itself');
  assert.deepStrictEqual(h.persists, [], 'the hint writes no state');
  h.at(21000, () => h.car.set({ beltDR: 0 }, h.t));
  h.run(21999);
  assert.strictEqual(h.status, 'out', 'unbuckled: the hint goes');
  h.at(22000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(35000);
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned: ' + h.seat().SLV);
  assert.strictEqual(h.status, 'ready', 'after the return the hint is gone');
});

test('after a wake in which the driver buckled and switched on, the hint appears only ' +
  'once belt, door, condition, gear and speed are heard again', () => {
  const h = standingInPBuckled();
  outAndBackIn(h);
  h.sleep(25000, 600000, 5000);                       // wakes at 30 s
  h.at(26000, () => h.car.set({ beltDR: 1, cond: READY }, h.t));   // while the unit sleeps
  h.at(27000, () => h.car.set({ cond: DRIVING }, h.t));
  h.run(30000);                                       // the wake: the condition is heard, the rest not yet
  assert.strictEqual(h.status, 'out', 'nothing heard again yet');
  h.run(30040);                                       // gear heard (30 ms); door, belt and speed not yet
  assert.strictEqual(h.status, 'out', 'door, belt and speed not heard yet');
  h.run(30070);                                       // door heard (60 ms); belt and speed not yet
  assert.strictEqual(h.status, 'out', 'belt and speed not heard yet');
  h.run(30230);                                       // belt heard (200 ms); speed not yet
  assert.strictEqual(h.status, 'out', 'speed not heard yet');
  h.run(30300);                                       // speed heard (280 ms): all conditions hold
  assert.strictEqual(h.status, BUCKLE_AGAIN);
  h.run(60000);
  assert.ok(h.car.jobs.every((j) => j.t < 9000), 'nothing moves');
});

test('the driver hint drops when a condition stops holding and comes back when it returns without ' +
  'a return event (belt 0, belt unknown, belt unheard, door open, car off, not standing)', () => {
  const fresh = () => {
    const h = outHintHarness();
    h.run(2000);
    assert.strictEqual(h.status, BUCKLE_AGAIN);
    return h;
  };
  // belt 0: no hint; a later buckle is a return event, so it is not tested to bring the hint back
  let h = fresh();
  h.at(3000, () => h.car.set({ beltDR: 0 }, h.t));
  h.run(4000);
  assert.strictEqual(h.status, 'out', 'belt 0');
  // belt unknown (3): no hint; back to 1 is no buckle edge (no 0 heard), so the hint returns
  h = fresh();
  h.at(3000, () => h.car.set({ beltDR: 3 }, h.t));
  h.run(4000);
  assert.strictEqual(h.status, 'out', 'belt 3');
  h.at(5000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(6000);
  assert.strictEqual(h.status, BUCKLE_AGAIN, 'belt 1 again (unknown to 1 is no buckle)');
  // belt not heard: no hint; when the first belts message arrives (1) it shows (no buckle edge)
  h = outHintHarness({ quiet: ['belt'] });
  h.run(2000);
  assert.strictEqual(h.status, 'out', 'belt not heard');
  h.car.quiet(['belt'], false);
  h.run(2600);
  assert.strictEqual(h.status, BUCKLE_AGAIN, 'belt 1 first heard');
  // door open then shut again: no door wait without a return event, the hint comes back
  h = fresh();
  h.at(3000, () => h.car.set({ doorDR: 1 }, h.t));
  h.run(4000);
  assert.strictEqual(h.status, 'out', 'door open');
  h.at(5000, () => h.car.set({ doorDR: 0 }, h.t));
  h.run(6000);
  assert.strictEqual(h.status, BUCKLE_AGAIN, 'door shut again');
  // car off: no hint (switching on would be a return event, so it is not brought back here)
  h = fresh();
  switchOffAt(h, 3000);
  h.run(4000);
  assert.strictEqual(h.status, 'out', 'car off');
  // the normal switch-off exit with the driver still buckled: plain Out, the hint is for the car on
  h = standingInPBuckled();
  switchOffAt(h, 1000);
  h.run(10000);
  assert.strictEqual(h.state.phase, 'out');
  assert.strictEqual(h.status, 'out', 'the normal switch-off exit');
  // standing: gear R or D drops it, P brings it back; speed 0.5 km/h drops it, 0 brings it back
  h = fresh();
  h.at(3000, () => h.car.set({ gear: GEAR_R }, h.t));
  h.run(4000);
  assert.strictEqual(h.status, 'out', 'gear R');
  h.at(5000, () => h.car.set({ gear: P }, h.t));
  h.run(6000);
  assert.strictEqual(h.status, BUCKLE_AGAIN, 'gear P again');
  h.at(7000, () => h.car.set({ gear: D }, h.t));
  h.run(8000);
  assert.strictEqual(h.status, 'out', 'gear D');
  h.at(9000, () => h.car.set({ gear: P }, h.t));
  h.run(10000);
  assert.strictEqual(h.status, BUCKLE_AGAIN, 'gear P again after D');
  h = fresh();
  h.at(3000, () => h.car.set({ speedKmh: 0.5 }, h.t));
  h.run(4000);
  assert.strictEqual(h.status, 'out', '0.5 km/h');
  h.at(5000, () => h.car.set({ speedKmh: 0 }, h.t));
  h.run(6000);
  assert.strictEqual(h.status, BUCKLE_AGAIN, 'standing again');
});

test('Fault, the door wait, the rear-passenger block and the waiting rest are no buckle-again hint', () => {
  // Fault: even with belt, door, car on and standing all holding; clearing it at a switch-on brings the hint
  let h = outHintHarness();
  h.at(2500, () => { h.car.o.silentGateway = true; });
  h.at(3000, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(3200, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(40000);
  assert.strictEqual(h.state.phase, 'fault', h.logs.join('\n'));
  assert.ok(/^fault/.test(h.status), h.status);
  assert.ok(h.status.indexOf('buckle again') < 0, 'no hint in Fault: ' + h.status);
  h.at(41000, () => { h.car.o.silentGateway = false; });
  switchOffAt(h, 41200);
  h.at(42500, () => h.car.set({ cond: DRIVING }, h.t));
  h.run(45000);
  assert.strictEqual(h.status, BUCKLE_AGAIN, 'the switch-on clears Fault to Out with the hint: ' + h.logs.slice(-5).join('\n'));
  // the door wait: its own detail shows, not the hint
  h = outReady();
  h.at(22000, () => h.car.set({ doorDR: 1 }, h.t));
  h.at(23000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(24000);
  assert.strictEqual(h.status, 'out: returns when the door shuts');
  // the rear passenger block during an exit, then the car on while the unit slept (a wake is no switch-on edge,
  // so the block stays): its own detail, not the hint
  h = standingInPBuckled();
  h.run(500);
  switchOffAt(h, 1000);
  h.at(2500, () => h.car.set({ beltRL: 1 }, h.t));
  h.sleep(6000, 600000, 1000);                              // wakes at 7 s
  h.at(6500, () => h.car.set({ cond: DRIVING }, h.t));     // while the unit sleeps
  h.run(12000);
  assert.strictEqual(h.state.phase, 'out');
  assert.strictEqual(h.state.blocked, 'rear passenger');
  assert.strictEqual(h.car.c.beltDR, 1);
  assert.strictEqual(h.car.c.doorDR, 0);
  assert.strictEqual(h.car.c.cond, DRIVING);
  assert.strictEqual(h.status, 'out: rear passenger');
  // the waiting rest at the next standstill (held by a rear passenger): its own detail, not the hint
  h = standingInPBuckled();
  h.run(500);
  outAndBackIn(h);
  h.run(20000);
  h.car.driveTo('SLV', 33100, h.t, 'driver');               // moved while out, ahead of where the driver sat
  h.at(27500, () => h.car.set({ gear: D }, h.t));
  h.at(28000, () => h.car.set({ cond: READY }, h.t));       // return, not standing: the rearward part waits
  h.at(28500, () => h.car.set({ beltDR: 1 }, h.t));
  h.at(34500, () => h.car.set({ beltRL: 1 }, h.t));         // holds the rest once standing
  h.at(35000, () => h.car.set({ gear: P }, h.t));
  h.run(34400);
  assert.strictEqual(h.state.phase, 'out', h.logs.join('\n'));
  assert.strictEqual(h.state.resume, true, h.logs.join('\n'));
  h.run(36000);
  assert.strictEqual(h.car.c.beltDR, 1);
  assert.strictEqual(h.car.c.doorDR, 0);
  assert.strictEqual(h.car.c.cond, READY);
  assert.strictEqual(h.car.c.gear, P);
  assert.strictEqual(h.state.resume, true, 'still waiting after the standstill: ' + h.logs.join('\n'));
  assert.strictEqual(h.status, 'out: returns at the next standstill');
});

test('a remote start active with the driver buckled, door shut, standing and car on does not hide ' +
  'the hint', () => {
  const h = outHintHarness({ car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0, remoteStart: true } });
  h.run(2000);
  assert.strictEqual(h.state.car.remoteStart, true);
  assert.strictEqual(h.status, BUCKLE_AGAIN);
  assert.deepStrictEqual(h.car.jobs, [], 'nothing moves');
});

test('passenger hint: passenger belt 1, door shut and standing, car off; the driver belt and door ' +
  'do not matter; belt 0 or door open drops it', () => {
  const h = outPassengerHintHarness();
  h.run(2000);
  assert.strictEqual(h.pstatus, BUCKLE_AGAIN);
  assert.notStrictEqual(h.status, BUCKLE_AGAIN, 'the driver seat is not Out');
  assert.strictEqual(h.state.car.cond, RESIDING, 'car off');
  // driver belt and door changes do not affect the passenger hint
  h.at(3000, () => h.car.set({ beltDR: 1 }, h.t));
  h.at(4000, () => h.car.set({ doorDR: 0 }, h.t));
  h.at(5000, () => h.car.set({ beltDR: 0, doorDR: 1 }, h.t));
  h.run(6000);
  assert.strictEqual(h.pstatus, BUCKLE_AGAIN);
  // passenger belt 0 drops it; belt unknown 3 gives no hint either
  h.at(7000, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(8000);
  assert.strictEqual(h.pstatus, 'out');
  h.at(9000, () => h.car.set({ beltPS: 3 }, h.t));
  h.run(10000);
  assert.strictEqual(h.pstatus, 'out');
  // passenger door open drops it; shutting it brings it back without a return event
  const d = outPassengerHintHarness();
  d.run(2000);
  assert.strictEqual(d.pstatus, BUCKLE_AGAIN);
  d.at(3000, () => d.car.set({ doorPS: 1 }, d.t));
  d.run(4000);
  assert.strictEqual(d.pstatus, 'out');
  d.at(5000, () => d.car.set({ doorPS: 0 }, d.t));
  d.run(6000);
  assert.strictEqual(d.pstatus, BUCKLE_AGAIN);
  assert.deepStrictEqual(d.car.jobs, [], 'nothing moves');
});

test('no state write while the hint comes and goes', () => {
  const h = outHintHarness();
  h.run(2000);
  assert.strictEqual(h.status, BUCKLE_AGAIN);
  assert.strictEqual(h.persists.length, 0);
  h.at(3000, () => h.car.set({ doorDR: 1 }, h.t));
  h.run(4000);
  assert.strictEqual(h.status, 'out');
  assert.strictEqual(h.persists.length, 0);
  h.at(5000, () => h.car.set({ doorDR: 0 }, h.t));
  h.run(6000);
  assert.strictEqual(h.status, BUCKLE_AGAIN);
  assert.strictEqual(h.persists.length, 0);
  h.at(7000, () => h.car.set({ gear: GEAR_R }, h.t));
  h.run(8000);
  assert.strictEqual(h.status, 'out');
  assert.strictEqual(h.persists.length, 0);
  h.at(9000, () => h.car.set({ gear: P }, h.t));
  h.run(10000);
  assert.strictEqual(h.status, BUCKLE_AGAIN);
  assert.deepStrictEqual(h.persists, [], 'no write while the hint toggles');
  assert.deepStrictEqual(h.car.jobs, [], 'nothing moves');
});

test('the gear P going silent for over 2 s drops the hint by itself, through the tick the core ' +
  'asked for, with no other signal', () => {
  const h = outHintHarness();
  h.run(1000);
  assert.strictEqual(h.status, BUCKLE_AGAIN);
  h.at(1500, () => h.car.quiet(['gear', 'belt', 'door'], true));
  h.run(1500);
  assert.strictEqual(h.status, BUCKLE_AGAIN);
  const gearAt = h.state.car.gearAt;
  assert.ok(gearAt !== null && 1500 - gearAt <= 500, 'the last P heard at ' + gearAt);
  assert.strictEqual(h.wakeAt, gearAt + 2001, 'the core asks for a tick when P goes stale');
  h.run(gearAt + 2000);
  assert.strictEqual(h.status, BUCKLE_AGAIN, 'still fresh at exactly 2 s');
  h.run(gearAt + 2020);
  assert.strictEqual(h.status, 'out', 'the hint drops by itself once P is stale');
});

test('restart: a saved state that makes no sense is ignored (Idle, nothing moves)', () => {
  [{ sitting: { SLV: 'x' } }, { sitting: {} }, { sitting: { SLV: 70000 } }, 'junk', null].forEach((saved) => {
    const h = standingInPBuckled({ core: { saved: saved } });
    h.at(2000, () => h.car.set({ beltDR: 0 }, h.t));
    h.at(3000, () => h.car.set({ beltDR: 1 }, h.t));
    h.run(10000);
    assert.deepStrictEqual(h.car.jobs, [], JSON.stringify(saved));
    assert.deepStrictEqual(h.statuses, ['starting', 'ready'], JSON.stringify(saved));
  });
});

// --- the rear passenger block ------------------------------------------------------------------------------------

test('rear passenger block (on by default): the rear-left belt buckled at the switch-off, nothing moves, height ' +
  'neither; the app sees blocked: rear passenger; the belt memory is persisted, no sitting position', () => {
  const h = standingInP({ settings: { exitMode: 'fixed', exitPosition: { SLV: 32800, SHV: 32400 } },
    car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltRL: 1 } } });
  switchOffAt(h, 2000);
  h.run(10000);
  assert.deepStrictEqual(h.car.jobs, [], 'no motor job');
  assert.deepStrictEqual(h.statuses, ['starting', 'ready', 'blocked']);
  assert.strictEqual(h.status, 'blocked: rear passenger');
  assert.deepStrictEqual(h.persists.map((p) => p.value), [{ automatic: true, rearBelt: true }], 'the memory only');
  assert.ok(h.persists.every((p) => !p.value.sitting), 'no sitting position');
});

test('rear passenger block off in the settings: the rear-left belt buckled at the switch-off, the exit runs', () => {
  const h = standingInP({ settings: { rearBlock: false }, car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltRL: 1 } } });
  h.run(1000);
  const before = h.seat();
  switchOffAt(h, 2000);
  h.run(10000);
  assert.ok(Math.abs(h.seat().SLV - (before.SLV - 200)) <= TOLERANCE, 'fore-aft ' + before.SLV + ' -> ' + h.seat().SLV);
  assert.deepStrictEqual(h.statuses, ['starting', 'ready', 'exiting', 'out']);
});

test('rear passenger block: the rear-left belt buckling during the exit stops the seat at once (STOP); the sitting ' +
  'position is kept and the next buckle of the driver returns the seat there; the app sees out: rear passenger', () => {
  const h = standingInPBuckled();
  h.run(500);
  const sat = h.seat();
  switchOffAt(h, 1000);
  h.at(2500, () => h.car.set({ beltRL: 1 }, h.t));
  h.run(2490);
  const moving = h.seat();
  h.run(9000);
  const stop = h.car.jobs.filter((j) => j.dir === 0)[0];
  assert.ok(stop && stop.t - 2500 <= 300, 'STOP within a round trip (' + (stop && stop.t - 2500) + ' ms)');
  assertMotorsStopped(h);
  assert.ok(h.seat().SLV < sat.SLV && h.seat().SLV > sat.SLV - 200 + 50, 'stopped part way: ' + sat.SLV + ' -> ' +
    moving.SLV + ' -> ' + h.seat().SLV);
  assert.deepStrictEqual(h.statuses, ['starting', 'ready', 'exiting', 'out']);
  assert.strictEqual(h.status, 'out: rear passenger');
  assert.strictEqual(h.persists.length, 1);
  assert.strictEqual(h.persists[0].value.sitting.SLV, sat.SLV, 'the sitting position is kept');
  h.at(9500, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(12000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(25000);
  assert.ok(Math.abs(h.seat().SLV - sat.SLV) <= TOLERANCE, 'returned: ' + h.seat().SLV);
  assert.strictEqual(h.status, 'ready');
});

test('rear passenger block: blocked until the next switch-on; unbuckled before the switch-on, the next switch-off ' +
  'exits', () => {
  const h = standingInP({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltRL: 1 } } });
  switchOffAt(h, 1000);
  h.at(4000, () => h.car.set({ cond: READY, beltRL: 0 }, h.t));
  h.at(4500, () => h.car.set({ cond: DRIVING }, h.t));
  switchOffAt(h, 6000);
  h.run(3000);
  assert.strictEqual(h.status, 'blocked: rear passenger');
  h.run(4200);
  assert.strictEqual(h.status, 'ready', 'the switch-on clears it');
  h.run(14000);
  assert.deepStrictEqual(h.statuses, ['starting', 'ready', 'blocked', 'ready', 'exiting', 'out']);
  assert.ok(h.car.jobs.length > 0);
});

test('rear passenger block: a rear-left belt not heard (no belts message yet, or one with a bad CRC) is no ' +
  'rear passenger: the exit runs', () => {
  [null, 'ev 0x3530 0x8001 00faf1e0f1f0aa'].forEach((line) => {   // the second: driver and rear-left buckled, CRC wrong
    const h = standingInP({ car: { quiet: ['belt'], car: { cond: DRIVING, gear: P, speedKmh: 0 } } });
    if (line) h.at(500, () => h.input({ kind: 'line', line: line }));
    switchOffAt(h, 2000);
    h.run(10000);
    assert.ok(h.car.jobs.some((j) => j.axis === 'SLV' && j.dir === 2), String(line));
    assert.strictEqual(h.status, 'out', String(line));
  });
});

test('rear passenger block: only a rear-left belt heard buckled (1) is a rear passenger; 2 (no seat fitted) ' +
  'or 3 is not: the exit runs', () => {
  [2, 3].forEach((v) => {
    const h = standingInP({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltRL: v } } });
    switchOffAt(h, 2000);
    h.run(10000);
    assert.ok(h.car.jobs.some((j) => j.axis === 'SLV' && j.dir === 2), 'beltRL ' + v + ': the exit ran');
    assert.strictEqual(h.status, 'out', 'beltRL ' + v);
  });
});

// --- the rear passenger belt memory -------------------------------------------------------------------------------

test('rear passenger memory: buckled during the drive, unbuckled before the switch-off: nothing moves (height ' +
  'neither), the app sees blocked: rear passenger, the memory is persisted, no sitting position', () => {
  const h = standingInP({ settings: { exitMode: 'fixed', exitPosition: { SLV: 32800, SHV: 32400 } },
    car: { car: { cond: DRIVING, gear: P, speedKmh: 0 } } });
  h.run(1000);
  h.at(1500, () => h.car.set({ beltRL: 1 }, h.t));
  h.at(2000, () => h.car.set({ beltRL: 0 }, h.t));
  switchOffAt(h, 3000);
  h.run(10000);
  assert.deepStrictEqual(h.car.jobs, [], 'no motor job');
  assert.deepStrictEqual(h.statuses, ['starting', 'ready', 'blocked']);
  assert.strictEqual(h.status, 'blocked: rear passenger');
  assert.strictEqual(h.state.rearBelt, true, 'remembered');
  assert.deepStrictEqual(h.persists.map((p) => p.value), [{ automatic: true, rearBelt: true }], 'the memory only');
});

test('rear passenger memory: never buckled during the drive: the exit runs as today; "Disabled with rear ' +
  'passengers" off: a remembered belt does not block the exit', () => {
  const h = standingInP();
  h.run(1000);
  const before = h.seat();
  switchOffAt(h, 2000);
  h.run(10000);
  assert.ok(Math.abs(h.seat().SLV - (before.SLV - 200)) <= TOLERANCE, 'the exit ran');
  assert.strictEqual(h.status, 'out');
  assert.strictEqual(h.state.rearBelt, false);
  const r = standingInP({ settings: { rearBlock: false } });
  r.run(1000);
  r.at(1500, () => r.car.set({ beltRL: 1 }, r.t));
  r.at(2000, () => r.car.set({ beltRL: 0 }, r.t));
  const sat = r.seat();
  switchOffAt(r, 3000);
  r.run(11000);
  assert.strictEqual(r.state.rearBelt, true, 'remembered');
  assert.ok(Math.abs(r.seat().SLV - (sat.SLV - 200)) <= TOLERANCE, 'the exit ran: ' + (sat.SLV - r.seat().SLV));
  assert.strictEqual(r.status, 'out');
});

test('rear passenger memory: only a belt heard as exactly 1 sets it: 2, 3 and a belts message with a bad ' +
  'CRC do not; the exit runs', () => {
  [2, 3].forEach((v) => {
    const h = standingInP({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0 } } });
    h.run(800);
    h.at(1000, () => h.car.set({ beltRL: v }, h.t));
    h.at(1400, () => h.car.set({ beltRL: 0 }, h.t));
    switchOffAt(h, 2000);
    h.run(10000);
    assert.strictEqual(h.state.rearBelt, false, 'beltRL ' + v);
    assert.strictEqual(h.status, 'out', 'beltRL ' + v);
    assert.ok(h.car.jobs.some((j) => j.axis === 'SLV' && j.dir === 2), 'beltRL ' + v + ': the exit ran');
  });
  // rear-left byte 4 low bits 1, but the CRC does not check: not heard
  const h = standingInP({ car: { quiet: ['belt'], car: { cond: DRIVING, gear: P, speedKmh: 0 } } });
  h.at(500, () => h.input({ kind: 'line', line: 'ev 0x3530 0x8001 00faf1e0f1f0aa' }));
  switchOffAt(h, 2000);
  h.run(10000);
  assert.strictEqual(h.state.rearBelt, false);
  assert.strictEqual(h.status, 'out');
});

test('the rear belt memory clears at the next switch-on after the car was switched off, and at nothing else: not the ' +
  'switch-off, easy exit off/on, the master switch off/on or Comfort\'s easy exit on/off', () => {
  const h = standingInP();
  h.run(500);
  h.at(800, () => h.car.set({ beltRL: 1 }, h.t));
  h.at(1200, () => h.car.set({ beltRL: 0 }, h.t));
  h.run(1300);
  assert.strictEqual(h.state.rearBelt, true);
  h.settings({ enabled: false });
  h.settings({ enabled: true });
  h.master(false);
  h.master(true);
  h.comfort(true);
  h.comfort(false);
  assert.strictEqual(h.state.rearBelt, true, 'still remembered after all of those');
  switchOffAt(h, 2000);
  h.run(3000);
  assert.strictEqual(h.status, 'blocked: rear passenger');
  assert.strictEqual(h.state.rearBelt, true, 'the switch-off does not clear it');
  h.at(4000, () => h.car.set({ cond: READY }, h.t));
  h.at(4500, () => h.car.set({ cond: DRIVING }, h.t));
  h.run(5000);
  assert.strictEqual(h.status, 'ready');
  assert.strictEqual(h.state.rearBelt, false, 'cleared at the switch-on');
  assert.deepStrictEqual(h.persists.map((p) => p.value).slice(-1), [{ automatic: true }], 'cleared on disk');
});

test('the rear belt memory survives a sleep and a service restart; a restart while the car is on is no switch-on; a ' +
  'restart while the car is off still clears at the next switch-on; an older saved state without the field reads as ' +
  'not remembered', () => {
  const h = standingInP();
  h.run(500);
  h.at(800, () => h.car.set({ beltRL: 1 }, h.t));
  h.at(1200, () => h.car.set({ beltRL: 0 }, h.t));
  h.sleep(2000, 3600 * 1000);
  h.run(5000);
  assert.strictEqual(h.state.rearBelt, true, 'the memory survived the sleep');
  switchOffAt(h, 6000);
  h.run(7000);
  assert.strictEqual(h.status, 'blocked: rear passenger', 'still blocked after the sleep');
  const saved = h.persists[h.persists.length - 1].value;
  assert.strictEqual(saved.rearBelt, true, 'the memory was persisted');
  const r = new Harness({ core: { saved: saved }, car: { car: { cond: DRIVING, gear: P, speedKmh: 0 } } });
  r.run(1000);
  assert.strictEqual(r.state.rearBelt, true, 'a restart while on is no switch-on');
  assert.deepStrictEqual(r.persists, [], 'nothing written at the restart');
  switchOffAt(r, 2000);
  r.run(3000);
  assert.strictEqual(r.status, 'blocked: rear passenger');
  r.at(4000, () => r.car.set({ cond: READY }, r.t));
  r.at(4500, () => r.car.set({ cond: DRIVING }, r.t));
  r.run(5000);
  assert.strictEqual(r.state.rearBelt, false, 'cleared at the switch-on');
  const o = new Harness({ core: { saved: { automatic: true, rearBelt: true } },
    car: { car: { cond: RESIDING, gear: P, speedKmh: 0 } } });
  o.run(1000);
  assert.strictEqual(o.state.rearBelt, true);
  o.at(1500, () => o.car.set({ cond: READY }, o.t));
  o.at(2000, () => o.car.set({ cond: DRIVING }, o.t));
  o.run(2500);
  assert.strictEqual(o.state.rearBelt, false, 'cleared at the switch-on after booting while off');
  const old = new Harness({ core: { saved: { automatic: true } }, car: { car: { cond: DRIVING, gear: P, speedKmh: 0 } } });
  old.run(1000);
  assert.strictEqual(old.state.rearBelt, false, 'an older state file without rearBelt');
  assert.strictEqual(old.status, 'ready');
});

test('auto start/stop (condition driving throughout) does not clear the memory; a remote start (condition ' +
  'standby with the engine run active) does not either; a belt buckled after the switch-off before any exit, across ' +
  'a remote start, is remembered until the driver\'s switch-on', () => {
  const h = standingInP();
  h.run(500);
  h.at(800, () => h.car.set({ beltRL: 1 }, h.t));
  h.at(1200, () => h.car.set({ beltRL: 0 }, h.t));
  h.at(2000, () => h.car.set({ gear: D }, h.t));
  h.at(2200, () => h.car.set({ gear: P }, h.t));
  switchOffAt(h, 3000);
  h.run(4000);
  assert.strictEqual(h.status, 'blocked: rear passenger');
  assert.strictEqual(h.state.rearBelt, true);
  const r = new Harness({ core: AUTOMATIC, car: { car: { cond: DRIVING, gear: P, speedKmh: 3 } } });
  switchOffAt(r, 1000);   // not standing: no exit, no trigger for one later
  r.run(2000);
  r.at(2200, () => r.car.set({ beltRL: 1 }, r.t));
  r.at(2600, () => r.car.set({ beltRL: 0 }, r.t));
  r.at(3000, () => r.car.set({ cond: RESIDING, remoteStart: true }, r.t));
  r.at(3500, () => r.car.set({ remoteStart: false }, r.t));
  r.run(4000);
  assert.strictEqual(r.state.rearBelt, true, 'remembered after the switch-off and across the remote start');
  assert.deepStrictEqual(r.persists.map((p) => p.value), [{ automatic: true, rearBelt: true }], 'persisted');
  assert.deepStrictEqual(r.car.jobs, [], 'no exit after the switch-off');
  r.at(4500, () => r.car.set({ cond: READY, speedKmh: 0 }, r.t));
  r.at(5000, () => r.car.set({ cond: DRIVING }, r.t));
  r.run(6000);
  assert.strictEqual(r.state.rearBelt, false, 'the driver switch-on clears it');
  switchOffAt(r, 7000);
  r.run(16000);
  assert.strictEqual(r.status, 'out', 'then the exit runs');
  assert.ok(Math.abs(r.seat().SLV - (33000 - 200)) <= TOLERANCE, 'seat out: ' + r.seat().SLV);
});

test('a front seat fold does not clear the memory, and the memory blocks only the exit: a rearward return ' +
  'still runs while the remembered belt is unbuckled now (it uses the belt value now)', () => {
  const h = standingInP();
  h.run(500);
  h.at(800, () => h.car.set({ beltRL: 1 }, h.t));
  h.at(1200, () => h.car.set({ beltRL: 0 }, h.t));
  h.at(1500, () => {
    h.car.driveTo('SLV', 36500, h.t);     // a fold drives the seat forward by itself
    h.input({ kind: 'line', line: 'ev 0xb51b 0x801c 0000000f0117fffe' });
  });
  h.at(16000, () => h.car.driveTo('SLV', 33000, h.t));
  switchOffAt(h, 24000);
  h.run(35000);
  assert.strictEqual(h.state.rearBelt, true, 'the fold did not clear it');
  assert.strictEqual(h.status, 'blocked: rear passenger', 'and it still blocks the exit');
  assert.deepStrictEqual(h.car.jobs, [], 'no motor job of ours');
  const r = outReady();
  r.at(13000, () => r.car.seatSwitch('SLV', 1, r.t, 8000));
  r.at(22000, () => r.car.set({ beltRL: 1 }, r.t));
  r.at(23000, () => r.car.set({ beltRL: 0 }, r.t));
  r.at(25000, () => r.car.set({ beltDR: 1 }, r.t));
  r.run(40000);
  assert.strictEqual(r.state.rearBelt, true, 'remembered');
  assert.strictEqual(r.status, 'ready');
  assert.ok(Math.abs(r.seat().SLV - 33000) <= TOLERANCE, 'returned rearward: ' + r.seat().SLV);
  assert.ok(jobsSent(r).some((j) => j.t >= 25000 && j.axis === 'SLV' && j.dir === 2), 'a rearward fore-aft job');
});

test('a rear-left belt heard buckled during the exit sets the memory and stops the exit; the write waits ' +
  'until no move runs', () => {
  const h = standingInPBuckled();
  h.run(500);
  switchOffAt(h, 1000);
  h.at(2500, () => h.car.set({ beltRL: 1 }, h.t));
  h.run(10000);
  assert.strictEqual(h.status, 'out: rear passenger');
  assert.strictEqual(h.state.rearBelt, true);
  assert.strictEqual(h.persists.length, 1, 'one write, after the stopped move ended');
  assert.ok(h.persists[0].t > 2500, 'not at the buckle while the move ran: ' + h.persists[0].t);
  assert.strictEqual(h.persists[0].value.rearBelt, true);
  assert.strictEqual(h.persists[0].value.sitting.SLV, 33000);
});

// --- exit positions ----------------------------------------------------------------------------------------------

const LEVELS = { little: 100, medium: 200, max: 250 };

test('Automatic: A little, Medium and Max move fore-aft back 100, 200 and 250 counts; the other axes stay', () => {
  Object.keys(LEVELS).forEach((level) => {
    const h = standingInP({ settings: { exitMode: 'automatic', moveBack: level } });
    h.run(1000);
    const before = h.seat();
    switchOffAt(h, 2000);
    h.run(15000);
    const after = h.seat();
    assert.ok(Math.abs(after.SLV - (before.SLV - LEVELS[level])) <= TOLERANCE, level + ': fore-aft ' + before.SLV + ' -> ' + after.SLV);
    assert.deepStrictEqual([after.SHV, after.LNV, after.SNV], [before.SHV, before.LNV, before.SNV], level + ': only fore-aft moves');
    assert.strictEqual(h.status, 'out', level);
    assertMotorsStopped(h);
  });
});

const SEAT = { SLV: 33000, SHV: 32700, LNV: 32500, SNV: 32700 };   // the simulated seat's start (sim-car.js)

function fixedExit(position, opts) {
  const o = opts || {};
  return new Harness({ settings: Object.assign({ exitMode: 'fixed', exitPosition: position }, o.settings), core: o.core,
    car: Object.assign({ car: { cond: DRIVING, gear: P, speedKmh: 0 } }, o.car) });
}

function near(h, axis, want, what) {
  const got = h.seat()[axis];
  assert.ok(Math.abs(got - want) <= TOLERANCE, (what || '') + ' ' + axis + ': want ' + want + ', got ' + got);
}

test('Fixed: the exit reaches the saved fore-aft and height; backrest and seat tilt stay', () => {
  const h = fixedExit({ SLV: 32750, SHV: 32500 });
  switchOffAt(h, 1000);
  h.run(15000);
  near(h, 'SLV', 32750);
  near(h, 'SHV', 32500);
  assert.deepStrictEqual([h.seat().LNV, h.seat().SNV], [SEAT.LNV, SEAT.SNV]);
  assert.strictEqual(h.status, 'out');
  assert.ok(h.car.maxMotors <= 2, 'at most two motors at once: ' + h.car.maxMotors);
  assertMotorsStopped(h);
  assert.deepStrictEqual(h.persists.filter((p) => p.value && p.value.sitting)[0].value.sitting, { SLV: SEAT.SLV, SHV: SEAT.SHV }, 'sitting: the axes the exit moves');
});

test('Fixed with all axes saved: the exit reaches all four, never more than two motors at once; the return brings ' +
  'all four back', () => {
  const h = fixedExit({ SLV: 32800, SHV: 32550, LNV: 32300, SNV: 32850 },
    { car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0 } } });
  switchOffAt(h, 1000);
  h.run(20000);
  ['SLV', 'SHV', 'LNV', 'SNV'].forEach((a) => near(h, a, { SLV: 32800, SHV: 32550, LNV: 32300, SNV: 32850 }[a], 'out'));
  assert.ok(h.car.maxMotors <= 2, 'at most two motors at once: ' + h.car.maxMotors);
  assert.strictEqual(h.status, 'out');
  h.at(21000, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(22000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(40000);
  Object.keys(SEAT).forEach((a) => near(h, a, SEAT[a], 'back'));
  assert.ok(h.car.maxMotors <= 2, 'at most two motors at once: ' + h.car.maxMotors);
  assertMotorsStopped(h);
});

// Counts the position reads that give this axis exactly 32768, from the lines the core hears.
function countReadsAt32768(h, axis) {
  const i = 3 + 2 * Proto.AXES.indexOf(axis);
  const seen = { n: 0 };
  h.observe((_, input) => {
    const msg = input.kind === 'line' ? Proto.parseLine(input.line) : null;
    const reply = msg && msg.type === 'ev' && msg.key === Proto.EV.gateway ? Proto.parseUdsReply(msg.hex) : null;
    const u = reply && reply.uds;
    if (u && u[0] === 0x62 && u[1] === 0xd7 && u[2] === 0x02 && u[i] === 0x80 && u[i + 1] === 0) seen.n++;
  });
  return seen;
}

// A Fixed exit at 1 s and the return on a buckle at 20 s, each in one try, with these axes where they belong after each.
function assertExitAndReturn(h, out, back, what) {
  switchOffAt(h, 1000);
  h.run(15000);
  const logs = () => what + ':\n' + h.logs.join('\n');
  assert.strictEqual(h.status, 'out', logs());
  Object.keys(out).forEach((axis) => near(h, axis, out[axis], what + ', out'));
  h.at(20000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(35000);
  assert.strictEqual(h.status, 'ready', logs());
  Object.keys(back).forEach((axis) => near(h, axis, back[axis], what + ', back'));
  assert.ok(!h.logs.some((l) => /position read|failed/.test(l)), logs());
  assertMotorsStopped(h);
}

const UNBUCKLED_IN_P = { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0 };

test('a height move read at exactly 32768 on its way: the exit and the return run through', () => {
  // the reads come some 20 counts apart, so enough starts and saved heights that some land on it
  const reads = { exit: 0, back: 0 };
  for (let i = 0; i < 40; i++) {
    const seat = Object.assign({}, SEAT, { SHV: 32680 + i });
    const exit = { SLV: 32950, SHV: 32810 + i };
    const h = fixedExit(exit, { car: { car: UNBUCKLED_IN_P, seat: seat } });
    const seen = countReadsAt32768(h, 'SHV');
    h.at(18000, () => { reads.exit += seen.n; seen.n = 0; });
    assertExitAndReturn(h, exit, seat, 'from height ' + seat.SHV + ' to ' + exit.SHV);
    reads.back += seen.n;
  }
  assert.ok(reads.exit > 0 && reads.back > 0, 'never read at exactly 32768: ' + JSON.stringify(reads));
});

test('a seat standing at exactly 32768 on fore-aft or height exits and returns, and so does a saved exit position of ' +
  'exactly 32768', () => {
  [['SLV', { SLV: 32600, SHV: 32600 }], ['SHV', { SLV: 32800, SHV: 32600 }]].forEach((c) => {
    const seat = Object.assign({}, SEAT); seat[c[0]] = 32768;
    assertExitAndReturn(fixedExit(c[1], { car: { car: UNBUCKLED_IN_P, seat: seat } }), c[1], seat, c[0] + ' standing there');
  });
  [{ SLV: 32768, SHV: 32600 }, { SLV: 32800, SHV: 32768 }].forEach((exit) => {
    // on the way to 32768 and at rest there: whatever count the seat lands on, one of these starts ends on it
    let reads = 0;
    for (let i = 0; i < 6; i++) {
      const seat = Object.assign({}, SEAT, { SLV: SEAT.SLV + i, SHV: SEAT.SHV + i });
      const h = fixedExit(exit, { car: { car: UNBUCKLED_IN_P, seat: seat } });
      const seen = countReadsAt32768(h, exit.SLV === 32768 ? 'SLV' : 'SHV');
      assertExitAndReturn(h, exit, seat, JSON.stringify(exit) + ' saved, start ' + i);
      reads += seen.n;
    }
    assert.ok(reads > 0, 'never read at exactly 32768: ' + JSON.stringify(exit));
  });
});

test('a seat without a height, backrest or seat tilt counter (always 32768): its position can be saved, the other axes ' +
  'move out and back, and that axis is never driven', () => {
  ['SHV', 'LNV', 'SNV'].forEach((axis) => {
    const seat = Object.assign({}, SEAT); seat[axis] = 32768;
    const h = fixedExit(null, { car: { car: UNBUCKLED_IN_P, seat: seat } });
    const saved = [];
    h.observe((_, input, before, r) => { r.out.saved.forEach((x) => saved.push(x)); });
    h.at(500, () => h.input({ kind: 'save-position', id: 7, seat: 'driver' }));
    h.run(900);
    assert.deepStrictEqual(saved, [{ id: '7', seat: 'driver', ok: true, position: seat }], axis + ': ' + JSON.stringify(saved));
    const exit = Object.assign({}, seat, { SLV: 32800, SHV: 32600 });
    exit[axis] = 32768;
    h.settings({ exitMode: 'fixed', exitPosition: exit });
    assertExitAndReturn(h, exit, seat, axis + ' not fitted');
    assert.ok(h.car.jobs.length > 0 && h.car.jobs.every((j) => j.axis !== axis), axis + ': ' + JSON.stringify(h.car.jobs));
  });
});

test('Fixed: sitting further back than the saved fore-aft, fore-aft stays where it is (never forward); height ' +
  'still moves', () => {
  const h = fixedExit({ SLV: 33100, SHV: 32500 });
  switchOffAt(h, 1000);
  h.run(15000);
  assert.strictEqual(h.seat().SLV, SEAT.SLV, 'fore-aft untouched');
  assert.ok(h.car.jobs.every((j) => j.axis !== 'SLV'), 'no fore-aft job at all');
  near(h, 'SHV', 32500);
  assert.strictEqual(h.status, 'out');
  assertMotorsStopped(h);
});

test('Fixed with no exit position saved: nothing moves, easy exit stays ready', () => {
  const h = fixedExit(null);
  switchOffAt(h, 1000);
  h.run(10000);
  assert.deepStrictEqual(h.car.jobs, []);
  assert.strictEqual(h.status, 'ready');
  assert.ok(h.logs.some((l) => /no exit position saved/.test(l)), h.logs.join('\n'));
});

test('Max into the end of the rails: the fore-aft drive stops making progress, the exit ends as done (out), with ' +
  'a STOP', () => {
  const h = standingInP({ settings: { moveBack: 'max' }, car: { car: { cond: DRIVING, gear: P, speedKmh: 0 },
    ends: { SLV: [32850, 38000] } } });
  switchOffAt(h, 1000);
  h.run(15000);
  assert.strictEqual(h.seat().SLV, 32850, 'at the end stop');
  assert.strictEqual(h.status, 'out');
  assert.strictEqual(h.persists.length, 1, 'persisted as a finished exit');
  assert.ok(h.car.jobs.filter((j) => j.dir === 0).length >= 1, 'a STOP');
  assertMotorsStopped(h);
  assert.ok(h.logs.some((l) => /end stop/.test(l)), h.logs.join('\n'));
});

test('a STOP answered just as it is sent again (the repeat crosses with the answer): the move still ends in place, ' +
  'no failed request, whatever the STOP\'s answer time', () => {
  for (let stopMs = 200; stopMs <= 1500; stopMs += 50) {
    const h = standingInP({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0 }, stopMs: stopMs } });
    switchOffAt(h, 1000);
    h.run(20000);
    assert.strictEqual(h.status, 'out', stopMs + ': ' + h.logs.join('\n'));
    assert.ok(!h.logs.some((l) => /failed|no answer/.test(l)), stopMs + ': ' + h.logs.join('\n'));
    near(h, 'SLV', 32800, String(stopMs));
    assertMotorsStopped(h);
  }
});

test('the end of the rails is never taken for the seat switch, wherever the reads fall as the seat gets there', () => {
  for (let end = 32850; end <= 32900; end += 1) {
    const h = standingInP({ settings: { moveBack: 'max' }, car: { car: { cond: DRIVING, gear: P, speedKmh: 0 },
      ends: { SLV: [end, 38000] } } });
    switchOffAt(h, 1000);
    h.run(15000);
    assert.ok(h.logs.some((l) => /end stop/.test(l)), end + ': ' + h.logs.join('\n'));
    assert.ok(!h.logs.some((l) => /seat switch/.test(l)), end + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.status, 'out');
    assertMotorsStopped(h);
  }
});

test('the driver holds the seat switch the way the return drives, past its end: the move ends without a fault and ' +
  'nothing drives the seat back against them', () => {
  for (let at = 26000; at <= 28600; at += 200) {
    const h = outReady();
    h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
    h.at(at, () => h.car.seatSwitch('SLV', 1, h.t, 6000));
    h.run(50000);
    assert.ok(jobsSent(h).every((j) => j.t < 25000 || j.dir !== 2), at + ': no rearward job: ' + h.logs.join('\n'));
    assert.ok(jobsSent(h).every((j) => j.t <= at + 6000), at + ': no job after the switch is let go: ' + h.logs.join('\n'));
    assert.ok(!h.statuses.some((x) => /fault/.test(x)), at + ': ' + h.statuses.join(' '));
    assertMotorsStopped(h);
  }
});

test('two axes ending together: the axis stopped second waits for the first STOP\'s answer, then its STOP goes out ' +
  '(one after the other), still lands within tolerance; planned, their ends are staggered', () => {
  // fore-aft 200 rearward (~3.9 s) and height 350 down (~3.9 s): their ends would coincide
  [{ staggerMs: 0 }, null].forEach((motion) => {
    const h = fixedExit({ SLV: 32800, SHV: 32350 }, { core: { motion: motion } });
    switchOffAt(h, 1000);
    h.run(15000);
    near(h, 'SLV', 32800, JSON.stringify(motion));
    near(h, 'SHV', 32350, JSON.stringify(motion));
    const stops = h.car.jobs.filter((j) => j.dir === 0);
    const first = { SLV: stops.filter((j) => j.axis === 'SLV')[0].t, SHV: stops.filter((j) => j.axis === 'SHV')[0].t };
    const gap = Math.abs(first.SLV - first.SHV);
    if (motion) assert.ok(gap >= 200 && gap <= 800, 'not staggered: STOPs acted ' + gap + ' ms apart');
    else assert.ok(gap >= 500, 'staggered: STOPs ' + gap + ' ms apart');
    assert.deepStrictEqual(h.car.dropped, [], 'both STOPs got through, nothing dropped');
    assert.ok(h.car.maxMotors <= 2);
    assertMotorsStopped(h);
  });
});

test('speeds learned per axis and direction: a slower height motor (engine off) and a slow gateway round trip ' +
  'still land within tolerance', () => {
  const h = fixedExit({ SLV: 32800, SHV: 32400 }, { car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1 },
    rates: { SHV: [65.0, 78.1], SLV: [44.4, 49.3] }, udsMs: 350, actMs: 175 } });
  switchOffAt(h, 1000);
  h.run(20000);
  near(h, 'SLV', 32800, 'out');
  near(h, 'SHV', 32400, 'out');
  h.at(21000, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(22000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(40000);
  near(h, 'SLV', SEAT.SLV, 'back');
  near(h, 'SHV', SEAT.SHV, 'back');
  assertMotorsStopped(h);
});

test('a very slow gateway (round trips of 1 and 1.5 s, the bench\'s case): three axes land within ' +
  'tolerance or short of it, never past it; at 1 s no running motor is left to the module\'s own 3 s stop', () => {
  // the workspace bench found both: the height ran 36-115 counts past its target (its STOP planned only at the read
  // after its first job, a round trip too late) and fore-aft stopped 102 short, its job not resent for 5 s
  [1000, 1500].forEach((udsMs) => {
    const to = { SLV: SEAT.SLV - 250, SHV: SEAT.SHV - 120, LNV: SEAT.LNV + 80 };
    const h = fixedExit(to, { car: { rates: { SLV: [44.4, 49.3], SHV: [65.0, 78.1], LNV: [59.3, 71.8] },
      udsMs: udsMs, actMs: udsMs / 2 } });
    switchOffAt(h, 1000);
    h.run(40000);
    Object.keys(to).forEach((a) => {
      const past = (h.seat()[a] - to[a]) * Math.sign(to[a] - SEAT[a]);
      assert.ok(past <= TOLERANCE, udsMs + ' ms: ' + a + ' ' + past + ' counts past ' + to[a]);
    });
    if (udsMs > 1000) { assertMotorsStopped(h); return; }   // 1.5 s: a job and its read take the module's whole 3 s
    const jobs = h.car.jobs;
    jobs.forEach((j, i) => {
      if (j.dir === 0) return;
      const next = jobs.slice(i + 1).filter((k) => k.axis === j.axis)[0];
      assert.ok(next && next.t - j.t < 3000, udsMs + ' ms: ' + j.axis + ' job at ' + j.t + ' left to the module\'s 3 s stop');
    });
    assertMotorsStopped(h);
  });
});

// --- what counts as standing -------------------------------------------------------------------------------------

const NEUTRAL = 1;
const BRAKE_ON = 1;
const BRAKE_OFF = 0;

test('creeping in D at 0.36-1.8 km/h never counts as standing, even with a P heard moments before', () => {
  [0.36, 0.8, 1.8].forEach((kmh) => {
    const h = new Harness({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0 } } });
    h.at(1000, () => h.car.set({ gear: D }, h.t));
    h.at(1200, () => h.car.set({ speedKmh: kmh }, h.t));
    switchOffAt(h, 1500);
    h.run(8000);
    assert.deepStrictEqual(h.car.jobs, [], kmh + ' km/h');
  });
});

test('a gear P heard more than 2 s ago does not count (the gear signal went silent)', () => {
  const h = standingInP();
  h.at(1000, () => h.car.quiet(['gear'], true));      // the last P was heard at ~502 ms
  switchOffAt(h, 2600);
  h.run(9000);
  assert.deepStrictEqual(h.car.jobs, []);
  assert.ok(h.logs.some((l) => /not standing/.test(l)), h.logs.join('\n'));
});

test('a gear P heard within 2 s counts (the gear signal silent for less than that)', () => {
  const h = standingInP();
  h.at(1000, () => h.car.quiet(['gear'], true));      // the last P was heard at ~502 ms
  h.at(2450, () => h.car.quiet(['gear'], false));     // back in time: the move goes on (P again at ~2502)
  switchOffAt(h, 2300);
  h.run(9000);
  assert.ok(h.car.jobs.length > 0, 'the seat moved');
});

test('rpm never counts (Comfort\'s bug 003): rolling with the engine stopped and the speed still coming, no exit', () => {
  // rpm is a getter the core never asks for; the speed reports the roll, whatever the engine does
  const h = new Harness({ car: { car: { cond: DRIVING, gear: D, speedKmh: 8 } } });
  h.at(1000, () => h.car.set({ gear: P }, h.t));       // as a broken gear reading could say
  switchOffAt(h, 1500);
  h.run(8000);
  assert.deepStrictEqual(h.car.jobs, []);
  assert.ok(h.sent.every((x) => !/ 0xb513 /.test(x.line)), 'no rpm request');
});

// The head unit sleeps at `at` for `ms` of wall time and wakes WAKE later (monotonic: its clock paused meanwhile).
const WAKE = 1000;

test('a sleep makes every reading stale: a switch-off heard after the wake, before the gear and speed are heard ' +
  'again, moves nothing, though P and 0 km/h were heard moments before the sleep (monotonic)', () => {
  const h = standingInP();
  h.sleep(4600, 3600 * 1000);                        // the last P at ~4502 ms
  // after the wake the condition comes first (visit 4: the condition, then the gear 30 ms later)
  h.at(4600 + WAKE + 5, () => h.car.set({ cond: ENDING }, h.t));
  h.run(12000);
  assert.deepStrictEqual(h.car.jobs, []);
});

test('after a sleep, no exit until both gear and speed are heard again; then it exits', () => {
  const h = standingInP();
  h.at(4000, () => h.car.quiet(['speed'], true));
  h.sleep(4600, 3600 * 1000);
  h.at(8000, () => h.car.set({ cond: READY }, h.t));   // the gear is heard again, the speed not yet
  switchOffAt(h, 9000);
  h.run(12000);
  assert.deepStrictEqual(h.car.jobs, [], 'gear heard again, speed not');
  h.at(13000, () => { h.car.quiet(['speed'], false); h.car.set({ speedKmh: 0.3 }, h.t); });
  h.at(13500, () => h.car.set({ speedKmh: 0 }, h.t));
  h.at(14000, () => h.car.set({ cond: READY }, h.t));
  switchOffAt(h, 15000);
  h.run(22000);
  assert.ok(h.car.jobs.length > 0 && h.car.jobs[0].t >= 15000, 'the exit once both are heard');
});

// A car that never sends a gear (a manual): the speed alone decides, the parking brake is not used.
function manualCar(car, opts) {
  return new Harness(Object.assign({ car: { quiet: ['gear'], car: Object.assign({ cond: DRIVING, gear: NEUTRAL, speedKmh: 0,
    brake: BRAKE_ON }, car) } }, opts));
}

test('manual rule: no gear signal ever, last speed under 0.5 km/h: the seat moves back, whatever the parking ' +
  'brake says (on, off, applying, releasing, never heard); nothing persisted about the gearbox', () => {
  [{ brake: BRAKE_ON }, { brake: BRAKE_OFF }, { brake: 4 }, { brake: 2 }, { speedKmh: 0.4 }].forEach((c) => {
    const h = manualCar(c);
    switchOffAt(h, 2000);
    h.run(10000);
    assert.ok(h.car.jobs.length > 0, 'the seat moved: ' + JSON.stringify(c));
    assert.deepStrictEqual(h.persists.map((p) => p.value.automatic), [undefined], 'the exit only');
  });
  const h = manualCar({}, { car: { quiet: ['gear', 'brake'], car: { cond: DRIVING, speedKmh: 0, brake: BRAKE_OFF } } });
  switchOffAt(h, 2000);
  h.run(10000);
  assert.ok(h.car.jobs.length > 0, 'brake never heard');
});

test('manual rule: rolling at 0.5 km/h or more, or no speed ever heard: no exit', () => {
  [{ speedKmh: 0.5 }, { speedKmh: 0.8 }, { speedKmh: 12 }].forEach((c) => {
    const h = manualCar(c);
    switchOffAt(h, 2000);
    h.run(10000);
    assert.deepStrictEqual(h.car.jobs, [], JSON.stringify(c));
  });
  const h = manualCar({}, { car: { quiet: ['gear', 'speed'], car: { cond: DRIVING, speedKmh: 0 } } });
  switchOffAt(h, 2000);
  h.run(10000);
  assert.deepStrictEqual(h.car.jobs, [], 'speed never heard');
});

test('manual rule: a car that reports gears but has never reported P counts as standing on speed alone (D, 0 km/h: exit; ' +
  'D, 0.8 km/h: none)', () => {
  const h = new Harness({ car: { car: { cond: DRIVING, gear: D, speedKmh: 0, brake: BRAKE_OFF } } });
  switchOffAt(h, 2000);
  h.run(10000);
  assert.ok(h.car.jobs.length > 0, 'the seat moved');
  const r = new Harness({ car: { car: { cond: DRIVING, gear: D, speedKmh: 0.8 } } });
  switchOffAt(r, 2000);
  r.run(10000);
  assert.deepStrictEqual(r.car.jobs, []);
});

test('gear P seen once makes it an automatic, saved at once: when the gear goes silent the manual rule no longer ' +
  'applies (parking brake on, 0 km/h, no exit)', () => {
  const h = new Harness({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0, brake: BRAKE_ON } } });
  h.run(1000);
  assert.deepStrictEqual(h.persists.map((p) => p.value), [{ automatic: true }], 'saved when P was first heard');
  h.at(1000, () => h.car.quiet(['gear'], true));
  switchOffAt(h, 5000);
  h.run(12000);
  assert.deepStrictEqual(h.car.jobs, []);
  assert.strictEqual(h.persists.length, 1, 'saved once');
});

test('the automatic is remembered across a restart: no gear heard after it, parking brake on, 0 km/h: no exit', () => {
  const h = manualCar({}, { core: { saved: { automatic: true } } });
  switchOffAt(h, 2000);
  h.run(10000);
  assert.deepStrictEqual(h.car.jobs, []);
  assert.deepStrictEqual(h.statuses, ['starting', 'ready'], 'restored as Idle, not Out');
  assert.deepStrictEqual(h.persists, [], 'nothing new to save');
});

test('the automatic memory stays when the return finishes; Out is still restored from a saved state that has it', () => {
  const h = standingInPBuckled();
  outAndBackIn(h);
  h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(40000);
  assert.deepStrictEqual(h.persists.map((p) => Object.keys(p.value).sort().join()), ['automatic,out,sitting', 'automatic']);
  const saved = h.persists[0].value;
  const r = new Harness({ core: { saved: saved },
    car: { seat: { SLV: saved.out.SLV }, car: { cond: DRIVING, gear: P, speedKmh: 0 } } });
  r.run(3000);
  assert.deepStrictEqual(r.statuses, ['out']);
});

// The visit-2 drive (fixtures/visit2-drive.tsv, its header has the timeline): the car's own condition,
// gear, speed, parking brake and doors replayed; the simulated car adds the seat, the belts (never buckled: none in
// the capture) and the remote start (not active). The backend has not seen P before: it learns it at the start.
const VISIT2 = { switchOff: 31924, switchOn: 102427, parkedOff: 488986, switchOnAgain: 518998, end: 526000,
  // switch-offs injected into the drive: rolling, at stops in D (auto start/stop), coasting fast
  injected: [{ t: 300000, what: 'rolling' }, { t: 310000, what: 'stopped in D' }, { t: 380000, what: 'stopped in D' },
    { t: 155000, what: 'creeping' }, { t: 400000, what: 'fast' }] };
function replayVisit2(inject) {
  const rec = loadRecording(path.join(__dirname, 'fixtures', 'visit2-drive.tsv'));
  const h = new Harness({ wall0: rec.wall0, car: { quiet: ['cond', 'gear', 'speed', 'brake', 'door'] } });
  h.replay(rec.events);
  (inject || []).forEach((t) => h.replay([{ t: t, line: 'ev 0x1531 0x8002 0c001112020c02' },
    { t: t + 240, line: 'ev 0x1531 0x8002 0500111202050e' }, { t: t + 2000, line: 'ev 0x1531 0x8002 0a001112020a02' }]));
  return h;
}

// The moves of a run, each as the time its first motor job went out.
function moveStarts(h) {
  const starts = [];
  let last = -Infinity;
  h.car.jobs.forEach((j) => { if (j.dir !== 0 && j.t - last > 3500) starts.push(j.t); if (j.dir !== 0) last = j.t; });
  return starts;
}

test('visit-2 drive replayed: the seat goes out at the two switch-offs in P and returns at the switch-ons after ' +
  'them; nothing moves while driving, reversing, creeping or at a light', () => {
  const h = replayVisit2();
  h.run(VISIT2.end);
  const starts = moveStarts(h);
  const near = (t, at) => t >= at && t - at < 800;
  assert.strictEqual(starts.length, 4, 'four moves: ' + starts);
  assert.ok(near(starts[0], VISIT2.switchOff) && near(starts[1], VISIT2.switchOn) && near(starts[2], VISIT2.parkedOff) &&
    near(starts[3], VISIT2.switchOnAgain), 'at the switch-offs and switch-ons: ' + starts);
  assertMotorsStopped(h);
});

test('visit-2 drive with switch-offs injected while rolling, creeping, fast and at stops in D: none of them moves ' +
  'the seat', () => {
  const h = replayVisit2(VISIT2.injected.map((x) => x.t));
  h.run(VISIT2.end);
  VISIT2.injected.forEach((x) => {
    assert.ok(h.car.jobs.every((j) => j.t < x.t || j.t > x.t + 3000), 'a move at the ' + x.what + ' switch-off (' + x.t + ')');
    assert.ok(h.logs.indexOf(x.t + ' switched off, not standing: no exit') >= 0, 'refused at ' + x.t);
  });
  assert.strictEqual(moveStarts(h).length, 4, 'the four real moves still happen');
});

// --- sitting position kept across trips (ee/13-drift) -----------------------------------------------------------

// A trip: switch on (if needed), switch off in P (exit), buckle with the door shut (return), unbuckle again.
function nextExit(h, t, at) {
  h.at(t, () => h.car.set({ cond: DRIVING }, h.t));
  h.run(at);
  switchOffAt(h, at);
  h.run(at + 8500);
}

test('sitting position: a return that misses by 7 counts, seat untouched, keeps the original sitting position', () => {
  // the reply's coast is 7, the controller starts assuming 0: the return stops 7 counts past where the driver sat
  const h = new Harness({ core: { saved: { automatic: true }, motion: { coastCounts: 0 } },
    car: { coastCounts: 7, car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0 } } });
  h.run(1000);
  switchOffAt(h, 1500);
  h.run(10000);
  h.at(12000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(22000);
  assert.strictEqual(h.status, 'ready');
  assert.strictEqual(h.seat().SLV, 33007, 'the return missed by 7 counts: ' + h.seat().SLV);
  nextExit(h, 23000, 25000);
  assert.strictEqual(h.status, 'out');
  assert.strictEqual(h.state.sitting.SLV, 33000, 'the remembered true sitting position is kept');
  assert.strictEqual(h.persists[h.persists.length - 1].value.sitting.SLV, 33000, 'and persisted');
});

test('sitting position: the same miss, then the driver moves the seat by 5 counts, keeps the new position', () => {
  const h = new Harness({ core: { saved: { automatic: true }, motion: { coastCounts: 0 } },
    car: { coastCounts: 7, car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0 } } });
  h.run(1000);
  switchOffAt(h, 1500);
  h.run(10000);
  h.at(12000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(22000);
  assert.strictEqual(h.seat().SLV, 33007, 'the return missed by 7 counts: ' + h.seat().SLV);
  h.at(23000, () => h.car.driveTo('SLV', 33012, h.t));       // the driver nudges the seat forward 5 counts
  h.run(25000);
  assert.strictEqual(h.seat().SLV, 33012, 'the driver moved it: ' + h.seat().SLV);
  nextExit(h, 26000, 28000);
  assert.strictEqual(h.status, 'out');
  assert.strictEqual(h.state.sitting.SLV, 33012, 'the moved position is the new sitting position');
  assert.strictEqual(h.persists[h.persists.length - 1].value.sitting.SLV, 33012, 'and persisted');
});

test('sitting position: 20 exits and returns in a row with a coast that makes each return miss: no drift', () => {
  const h = new Harness({ core: { saved: { automatic: true } },
    car: { coastCounts: 10, car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0 } } });
  let t = 1000;
  for (let i = 0; i < 20; i++) {
    h.at(t, () => h.car.set({ cond: DRIVING }, h.t));
    h.run(t + 800);
    switchOffAt(h, t + 1200);
    h.run(t + 9000);
    assert.strictEqual(h.status, 'out', 'trip ' + i + ': out');
    assert.strictEqual(h.state.sitting.SLV, 33000, 'trip ' + i + ': sitting position');
    assert.strictEqual(h.persists[h.persists.length - 1].value.sitting.SLV, 33000, 'trip ' + i + ': persisted sitting');
    h.at(t + 11000, () => h.car.set({ beltDR: 1 }, h.t));
    h.run(t + 20000);
    assert.strictEqual(h.status, 'ready', 'trip ' + i + ': returned');
    h.at(t + 20500, () => h.car.set({ beltDR: 0 }, h.t));
    t += 22000;
  }
});

// --- the seat switch signal (0xb512 0x8017) --------------------------------------------------------------------

// A 15-byte seat switch payload (bytes 10-14 = 01) with the given [byteIndex, value] pairs set.
function seatArray(pairs) {
  const b = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1];
  (pairs || []).forEach((p) => { b[p[0]] = p[1]; });
  return b;
}
function seatsHex(pairs) { return Proto.hexOf(seatArray(pairs)); }
function seatEvent(car, key, pairs) { return signals.onEvent(car, { type: 'ev', key: key, hex: seatsHex(pairs) }, 0); }

test('signals: seat switch bytes 0-3 (both values) and 9 are held on both seats; release is false, a byte 4-8 ' +
  'alone is unknown, a value like 03 is held, bytes 10-14 are ignored, a short payload is ignored', () => {
  const init = signals.init();
  assert.strictEqual(init.seatDR, null);
  assert.strictEqual(init.seatPS, null);
  assert.strictEqual(init.seatMemDR, null);
  ['driver', 'passenger'].forEach((seat) => {
    const key = seat === 'driver' ? Proto.EV.seat : Proto.EV.seatPS;
    const field = seat === 'driver' ? 'seatDR' : 'seatPS';
    [[0, 1], [0, 2], [1, 1], [1, 2], [2, 1], [2, 2], [3, 1], [3, 2], [9, 1], [9, 2]].forEach((pair) => {
      const car = signals.init();
      assert.deepStrictEqual(seatEvent(car, key, []), [], seat + ': first heard released is no edge');
      assert.strictEqual(car[field], false, seat + ': released');
      const edges = seatEvent(car, key, [pair]);
      assert.strictEqual(car[field], true, seat + ': byte ' + pair[0] + ' = ' + pair[1] + ' is held');
      const expected = [{ type: 'seat-switch-pressed', seat: seat }];
      if (seat === 'driver' && pair[0] === 9) expected.push({ type: 'seat-memory-pressed', seat: 'driver', button: pair[1] });
      assert.deepStrictEqual(edges, expected,
        seat + ': byte ' + pair[0] + ' = ' + pair[1] + ' press edge');
    });
    const car = signals.init();
    seatEvent(car, key, [[0, 1]]);
    assert.strictEqual(car[field], true);
    assert.deepStrictEqual(seatEvent(car, key, []), [], seat + ': release is no edge');
    assert.strictEqual(car[field], false, seat + ': release');
    const c3 = signals.init();
    seatEvent(c3, key, [[0, 3]]);
    assert.strictEqual(c3[field], true, seat + ': byte 0 = 03 is held');
    const cu = signals.init();
    assert.deepStrictEqual(seatEvent(cu, key, [[5, 1]]), [], seat + ': byte 5 alone is no press');
    assert.strictEqual(cu[field], null, seat + ': byte 5 alone is unknown');
    const ct = signals.init();
    seatEvent(ct, key, [[10, 2]]);
    assert.strictEqual(ct[field], false, seat + ': bytes 10-14 are ignored (released)');
    const cs = signals.init();
    seatEvent(cs, key, []);
    const before = JSON.stringify(cs);
    const short = signals.onEvent(cs, { type: 'ev', key: key, hex: '010000' }, 0);
    assert.deepStrictEqual(short, [], seat + ': short payload makes no edge');
    assert.strictEqual(JSON.stringify(cs), before, seat + ': short payload leaves the car unchanged');
  });
  const cm = signals.init();
  setMem(cm, []);
  assert.strictEqual(cm.seatMemDR, 0, 'memory 0');
  setMem(cm, [[9, 1]]);
  assert.strictEqual(cm.seatMemDR, 1, 'memory 1');
  setMem(cm, [[9, 0]]);
  assert.strictEqual(cm.seatMemDR, 0, 'memory released');
  setMem(cm, [[9, 2]]);
  assert.strictEqual(cm.seatMemDR, 2, 'memory 2');
  setMem(cm, [[9, 0]]);
  setMem(cm, [[9, 3]]);
  assert.strictEqual(cm.seatMemDR, null, 'other memory value unknown');
  setMem(cm, [[9, 0]]);
  seatEvent(cm, Proto.EV.seatPS, [[9, 2]]);
  assert.strictEqual(cm.seatMemDR, 0, 'passenger byte 9 does not set the driver memory');
  assert.strictEqual(cm.seatPS, true);
  function setMem(car, pairs) { seatEvent(car, Proto.EV.seat, pairs); }
});

test('signals: seat switch edges are false to true only (a first-heard held value is no edge); memory edges carry ' +
  'the button from released to 1 or 2', () => {
  ['driver', 'passenger'].forEach((seat) => {
    const key = seat === 'driver' ? Proto.EV.seat : Proto.EV.seatPS;
    const field = seat === 'driver' ? 'seatDR' : 'seatPS';
    const car = signals.init();
    assert.deepStrictEqual(seatEvent(car, key, [[0, 1]]), [], seat + ': first heard held is no edge');
    assert.strictEqual(car[field], true);
    assert.deepStrictEqual(seatEvent(car, key, [[0, 2]]), [], seat + ': held to held is no edge');
    assert.deepStrictEqual(seatEvent(car, key, []), [], seat + ': release is no edge');
    assert.strictEqual(car[field], false);
    assert.deepStrictEqual(seatEvent(car, key, [[1, 1]]), [{ type: 'seat-switch-pressed', seat: seat }],
      seat + ': released to held');
    const cu = signals.init();
    seatEvent(cu, key, [[5, 1]]);
    assert.strictEqual(cu[field], null);
    assert.deepStrictEqual(seatEvent(cu, key, [[0, 1]]), [], seat + ': unknown to held is no edge');
  });
  const m = signals.init();
  seatEvent(m, Proto.EV.seat, []);
  assert.deepStrictEqual(seatEvent(m, Proto.EV.seat, [[0, 1]]), [{ type: 'seat-switch-pressed', seat: 'driver' }]);
  assert.deepStrictEqual(seatEvent(m, Proto.EV.seat, [[0, 1], [9, 1]]),
    [{ type: 'seat-memory-pressed', seat: 'driver', button: 1 }], '0 to 1');
  assert.strictEqual(m.seatMemDR, 1);
  assert.deepStrictEqual(seatEvent(m, Proto.EV.seat, [[0, 1], [9, 2]]), [], '1 to 2 is no edge');
  assert.deepStrictEqual(seatEvent(m, Proto.EV.seat, [[0, 1], [9, 0]]), [], 'release is no edge');
  assert.deepStrictEqual(seatEvent(m, Proto.EV.seat, [[0, 1], [9, 2]]),
    [{ type: 'seat-memory-pressed', seat: 'driver', button: 2 }], '0 to 2');
  const f = signals.init();
  assert.deepStrictEqual(seatEvent(f, Proto.EV.seat, [[9, 1]]), [], 'first heard memory 1 is no edge');
  assert.deepStrictEqual(seatEvent(f, Proto.EV.seat, [[0, 1], [9, 3]]), [], 'unknown memory button is no edge');
  assert.strictEqual(f.seatMemDR, null);
});

test('signals: seatHeld per seat, memoryPressed and switchText', () => {
  const empty = signals.init();
  assert.strictEqual(signals.seatHeld(empty), false);
  assert.strictEqual(signals.seatHeld(empty, 'driver'), false);
  assert.strictEqual(signals.seatHeld(empty, 'passenger'), false);
  assert.strictEqual(signals.memoryPressed(empty), false);
  const car = signals.init();
  seatEvent(car, Proto.EV.seat, [[0, 1], [9, 2]]);
  assert.strictEqual(signals.seatHeld(car), true);
  assert.strictEqual(signals.seatHeld(car, 'driver'), true);
  assert.strictEqual(signals.seatHeld(car, 'passenger'), false);
  assert.strictEqual(signals.memoryPressed(car), true);
  const p = signals.init();
  seatEvent(p, Proto.EV.seatPS, [[1, 1]]);
  assert.strictEqual(signals.seatHeld(p), false);
  assert.strictEqual(signals.seatHeld(p, 'driver'), false);
  assert.strictEqual(signals.seatHeld(p, 'passenger'), true);
  assert.strictEqual(signals.memoryPressed(p), false);
  p.seatMemDR = 1; assert.strictEqual(signals.memoryPressed(p), true);
  p.seatMemDR = 2; assert.strictEqual(signals.memoryPressed(p), true);
  p.seatMemDR = 0; assert.strictEqual(signals.memoryPressed(p), false);
  p.seatMemDR = null; assert.strictEqual(signals.memoryPressed(p), false);
  const text = (pairs) => signals.switchText(Proto.bytes(seatsHex(pairs)));
  assert.strictEqual(text([]), '');
  assert.strictEqual(text([[10, 2]]), '', 'bytes 10-14 ignored');
  assert.strictEqual(text([[0, 1]]), 'fore-aft forward');
  assert.strictEqual(text([[0, 2]]), 'fore-aft rearward');
  assert.strictEqual(text([[1, 1]]), 'height up');
  assert.strictEqual(text([[1, 2]]), 'height down');
  assert.strictEqual(text([[2, 1]]), 'backrest forward');
  assert.strictEqual(text([[2, 2]]), 'backrest back');
  assert.strictEqual(text([[3, 1]]), 'tilt up');
  assert.strictEqual(text([[3, 2]]), 'tilt down');
  assert.strictEqual(text([[9, 1]]), 'memory 1');
  assert.strictEqual(text([[9, 2]]), 'memory 2');
  assert.strictEqual(text([[0, 3]]), 'byte 0 = 03');
  assert.strictEqual(text([[9, 3]]), 'byte 9 = 03');
  assert.strictEqual(text([[5, 1]]), 'byte 5 = 01 (unknown)');
  assert.strictEqual(text([[4, 10]]), 'byte 4 = 0a (unknown)');
  assert.strictEqual(text([[0, 1], [1, 2], [9, 2]]), 'fore-aft forward, height down, memory 2');
});

// The fore-aft switch / memory 1 held in the car's own signal for ms (0: left held), and optionally released again.
function seatPress(h, field, t, ms) {
  const on = {}; on[field] = true;
  h.at(t, () => h.car.set(on, h.t));
  if (ms) {
    const off = {}; off[field] = false;
    h.at(t + ms, () => h.car.set(off, h.t));
  }
}

// [byteIndex, value] pairs held in a seat's own signal for ms (0: left held), and optionally released again.
function seatSignal(h, seat, pairs, t, ms) {
  const field = seat === 'passenger' ? 'seatPS' : 'seatDR';
  const on = {}; on[field] = pairs;
  h.at(t, () => h.car.set(on, h.t));
  if (ms) {
    const off = {}; off[field] = null;
    h.at(t + ms, () => h.car.set(off, h.t));
  }
}

test('M5: a tap of the fore-aft switch signal during the rearward exit stops at once (STOP within a gateway round ' +
  'trip), as the seat switch: Out, sitting position kept, no further job, nothing learned', () => {
  [{ at: 1500, ms: 200 }, { at: 1700, ms: 10 }, { at: 1800, ms: 200 }, { at: 2200, ms: 400 }].forEach((c) => {
    const h = standingInP();
    switchOffAt(h, 1000);
    seatPress(h, 'seatFA', c.at, c.ms);
    h.run(15000);
    const sent = h.sent.filter((x) => x.t >= c.at && / urgent$/.test(x.line))[0];
    assert.ok(sent && sent.t - c.at <= 200, JSON.stringify(c) + ': STOP goes out within one round trip (' +
      (sent && sent.t - c.at) + ' ms)');
    const stop = stopAfter(h, c.at);
    assert.ok(stop && stop.t - c.at <= 300, JSON.stringify(c) + ': the module gets STOP within a round trip (' +
      (stop && stop.t - c.at) + ' ms)');
    assert.strictEqual(h.status, 'out', JSON.stringify(c) + ': ' + h.logs.join('\n'));
    assert.ok(h.logs.some((l) => /the seat switch: stop/.test(l)), JSON.stringify(c) + ': ' + h.logs.join('\n'));
    assert.ok(!h.logs.some((l) => /end stop|failed/.test(l)), JSON.stringify(c) + ': ' + h.logs.join('\n'));
    assert.ok(jobsSent(h).every((j) => j.t <= c.at), JSON.stringify(c) + ': no motor job after the press: ' +
      JSON.stringify(jobsSent(h)));
    assert.strictEqual(h.persists.length, 1, JSON.stringify(c));
    assert.strictEqual(h.persists[0].value.sitting.SLV, 33000, JSON.stringify(c) + ': sitting kept');
    assert.deepStrictEqual(h.state.learned, {}, JSON.stringify(c) + ': nothing learned');
    assertMotorsStopped(h);
  });
  // every switch value of the driver's signal (visit 8 M9: a forward tap, [[0, 1]]), and memory 2
  [[[0, 1]], [[0, 2]], [[1, 1]], [[1, 2]], [[2, 1]], [[2, 2]], [[3, 1]], [[3, 2]], [[9, 2]]].forEach((pairs) => {
    const h = standingInP();
    switchOffAt(h, 1000);
    const at = 1800;
    seatSignal(h, 'driver', pairs, at, 200);
    h.run(15000);
    const stop = stopAfter(h, at);
    assert.ok(stop && stop.t - at <= 300, JSON.stringify(pairs) + ': the module gets STOP within a round trip (' +
      (stop && stop.t - at) + ' ms)');
    assert.strictEqual(h.status, 'out', JSON.stringify(pairs) + ': ' + h.logs.join('\n'));
    assert.ok(h.logs.some((l) => /the seat switch: stop/.test(l)), JSON.stringify(pairs) + ': ' + h.logs.join('\n'));
    assert.ok(!h.logs.some((l) => /end stop|failed/.test(l)), JSON.stringify(pairs) + ': ' + h.logs.join('\n'));
    assert.ok(jobsSent(h).every((j) => j.t <= at), JSON.stringify(pairs) + ': no motor job after the press');
    assert.strictEqual(h.persists.length, 1, JSON.stringify(pairs));
    assert.strictEqual(h.persists[0].value.sitting.SLV, 33000, JSON.stringify(pairs) + ': sitting kept');
    assert.deepStrictEqual(h.state.learned, {}, JSON.stringify(pairs) + ': nothing learned');
    assertMotorsStopped(h);
  });
});

test('M6: the switch signal held during the exit, in or against the drive direction and with the seat frozen, is ' +
  'the seat switch, never the end stop; a press already released has ended the move too', () => {
  [{ what: 'seat frozen, held', rates: { SLV: [0, 0] }, at: 1700, ms: 2000 },
    { what: 'seat frozen, tapped', rates: { SLV: [0, 0] }, at: 1700, ms: 10 },
    { what: 'held rearward with the drive', at: 1600, ms: 2500, dir: Proto.MINUS },
    { what: 'held forward against the drive', at: 1600, ms: 2500, dir: Proto.PLUS }].forEach((c) => {
    const car = { car: { cond: DRIVING, gear: P, speedKmh: 0 } };
    if (c.rates) car.rates = c.rates;
    const h = new Harness({ core: AUTOMATIC, car: car });
    switchOffAt(h, 1000);
    h.at(c.at, () => {
      if (c.dir) h.car.seatSwitch('SLV', c.dir, h.t, c.ms);
      h.car.set({ seatFA: true }, h.t);
    });
    h.at(c.at + c.ms, () => h.car.set({ seatFA: false }, h.t));
    h.run(15000);
    assert.strictEqual(h.status, 'out', c.what + ': ' + h.logs.join('\n'));
    assert.ok(h.logs.some((l) => /the seat switch: stop/.test(l)), c.what + ': ' + h.logs.join('\n'));
    assert.ok(!h.logs.some((l) => /end stop/.test(l)), c.what + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.persists[0].value.sitting.SLV, 33000, c.what + ': sitting kept');
    assert.ok(jobsSent(h).every((j) => j.t <= c.at), c.what + ': no job after the press');
    assertMotorsStopped(h);
  });
});

test('memory 1 signal during the exit ends it as the seat switch: STOP at once, Out, sitting position kept, no retry', () => {
  const h = standingInP();
  switchOffAt(h, 1000);
  seatPress(h, 'seatMem1', 1800, 200);
  h.run(15000);
  const stop = stopAfter(h, 1800);
  assert.ok(stop && stop.t - 1800 <= 300, 'STOP at once (' + (stop && stop.t - 1800) + ' ms)');
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  assert.ok(h.logs.some((l) => /the seat switch: stop/.test(l)), h.logs.join('\n'));
  assert.ok(jobsSent(h).every((j) => j.t <= 1800), 'no motor job after the press');
  assert.strictEqual(h.persists[0].value.sitting.SLV, 33000, 'sitting kept');
  assert.strictEqual(tries(h).length, 1, 'no retry');
  assertMotorsStopped(h);
});

test('a switch held when a move would start starts nothing: no exit and no return, and after release the next ' +
  'proper switch-off / return event works (fore-aft switch and memory 1)', () => {
  ['seatFA', 'seatMem1'].forEach((field) => {
    const on = {}; on[field] = true;
    const off = {}; off[field] = false;

    // the exit at the switch-off
    const exitCar = { cond: DRIVING, gear: P, speedKmh: 0 };
    exitCar[field] = true;
    const e = standingInP({ car: { car: exitCar } });
    switchOffAt(e, 1000);
    e.run(4000);
    assert.deepStrictEqual(e.car.jobs, [], field + ': no exit job while held');
    assert.strictEqual(e.status, 'ready', field + ': no exit while held');
    assert.ok(e.logs.some((l) => /seat switch held: no exit/.test(l)), field + ': ' + e.logs.join('\n'));
    e.at(4200, () => e.car.set(off, e.t));
    e.at(4300, () => e.car.set({ cond: READY }, e.t));
    e.at(4400, () => e.car.set({ cond: DRIVING }, e.t));
    switchOffAt(e, 5000);
    e.run(15000);
    assert.strictEqual(e.status, 'out', field + ': exit after release and a new switch-off');
    near(e, 'SLV', 32800, field + ' exit');

    // the return at the buckle
    const r = outReady();
    r.at(24000, () => r.car.set(on, r.t));
    r.at(25000, () => r.car.set({ beltDR: 1 }, r.t));
    r.run(30000);
    assert.ok(jobsSent(r).every((j) => j.t < 24000), field + ': no return job while held');
    assert.strictEqual(r.status, 'out', field + ': no return while held');
    assert.strictEqual(r.state.sitting.SLV, 33000, field + ': sitting kept');
    r.at(31000, () => r.car.set(off, r.t));
    r.run(31500);
    assert.ok(jobsSent(r).every((j) => j.t < 24000), field + ': release alone does not return');
    r.at(32000, () => r.car.set({ beltDR: 0 }, r.t));
    r.at(33000, () => r.car.set({ beltDR: 1 }, r.t));
    r.run(45000);
    assert.ok(Math.abs(r.seat().SLV - 33000) <= TOLERANCE, field + ': returns on the next buckle: ' + r.seat().SLV);
  });
});

// Out with the rest of a return waiting: the seat moved forward while out, the return started while the car
// was driving (not standing), so its rearward rest waits while the car moves at 8 km/h in D.
function outResumeWaiting() {
  const h = outReady();
  h.at(15000, () => h.car.seatSwitch('SLV', 1, h.t, 9000));
  h.at(25000, () => h.car.set({ cond: READY }, h.t));
  h.at(25300, () => h.car.set({ gear: D }, h.t));
  h.at(25600, () => h.car.set({ speedKmh: 8 }, h.t));
  h.run(28000);
  assert.strictEqual(h.status, 'out: returns at the next standstill', h.logs.join('\n'));
  assert.strictEqual(h.state.resume, true);
  return h;
}

test('a press while the rest of a return waits cancels it like the door opening: nothing moves while held or ' +
  'after release, the next buckle returns it; while driving and held as the car stands', () => {
  ['seatFA', 'seatMem1'].forEach((field) => {
    const on = {}; on[field] = true;
    const off = {}; off[field] = false;

    // pressed and released while still driving: the rest does not run at the later standstill
    const a = outResumeWaiting();
    a.at(29000, () => a.car.set(on, a.t));
    a.at(31000, () => a.car.set(off, a.t));
    a.at(40000, () => a.car.set({ gear: P, speedKmh: 0 }, a.t));
    a.run(50000);
    assert.ok(a.logs.some((l) => /the rest of the return waits for the next return event/.test(l)),
      field + ': ' + a.logs.join('\n'));
    assert.strictEqual(a.state.resume, false, field + ': rest cancelled while driving');
    assert.ok(jobsSent(a).every((j) => j.t < 25000), field + ': nothing moves at press, release or standstill');
    assert.strictEqual(a.status, 'out', field);
    assert.strictEqual(a.state.sitting.SLV, 33000, field + ': sitting kept');
    assert.ok(a.seat().SLV > 33100, field + ': still where the driver put it: ' + a.seat().SLV);
    a.at(52000, () => a.car.set({ beltDR: 1 }, a.t));
    a.run(70000);
    assert.ok(Math.abs(a.seat().SLV - 33000) <= TOLERANCE, field + ': next buckle returns: ' + a.seat().SLV);
    assert.strictEqual(a.status, 'ready', field);

    // held as the car comes to a standstill, released later: nothing moves either
    const b = outResumeWaiting();
    b.at(40000, () => b.car.set(Object.assign({ gear: P, speedKmh: 0 }, on), b.t));
    b.run(45000);
    assert.ok(b.logs.some((l) => /the rest of the return waits for the next return event/.test(l)),
      field + ': ' + b.logs.join('\n'));
    assert.strictEqual(b.state.resume, false, field + ': rest cancelled at the standstill');
    assert.ok(jobsSent(b).every((j) => j.t < 25000), field + ': no rest job while held at the standstill');
    assert.strictEqual(b.status, 'out', field);
    b.at(46000, () => b.car.set(off, b.t));
    b.run(55000);
    assert.ok(jobsSent(b).every((j) => j.t < 25000), field + ': nothing moves after release');
    assert.strictEqual(b.status, 'out', field);
    assert.ok(b.seat().SLV > 33100, field + ': stays put after release: ' + b.seat().SLV);
    b.at(56000, () => b.car.set({ beltDR: 1 }, b.t));
    b.run(74000);
    assert.ok(Math.abs(b.seat().SLV - 33000) <= TOLERANCE, field + ': next buckle returns: ' + b.seat().SLV);
    assert.strictEqual(b.status, 'ready', field);
  });
});

test('a press while the rest of a return waits that moves the seat is judged by the read: ready (saved), and ' +
  'nothing moves at the standstill or the next buckle', () => {
  const h = outResumeWaiting();
  adjust(h, 29000, 2000, { dir: Proto.MINUS });
  h.run(36000);
  assert.ok(h.logs.some((l) => /the rest of the return waits for the next return event/.test(l)), h.logs.join('\n'));
  assert.ok(h.logs.some((l) => ADJUSTED.test(l)), h.logs.join('\n'));
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.sitting, null);
  assert.strictEqual(h.state.resume, false);
  assert.deepStrictEqual(h.persists[h.persists.length - 1].value, { automatic: true }, 'saved');
  h.at(40000, () => h.car.set({ gear: P, speedKmh: 0 }, h.t));
  h.at(42000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(55000);
  assert.ok(jobsSent(h).every((j) => j.t < 25000), 'no motor job');
});

test('a press during a return ends it as ready wherever it comes: before its last STOP, during the STOP ' +
  'confirmation, or after the motors were confirmed stopped (a finished return, not remembered for drift)', () => {
  // before the motors are confirmed stopped (during the STOP confirmation)
  const a = outReady();
  a.at(25000, () => a.car.set({ beltDR: 1 }, a.t));
  seatPress(a, 'seatFA', 30700, 200);
  a.run(40000);
  assert.ok(a.logs.some((l) => /the seat switch: stop/.test(l)), a.logs.join('\n'));
  assert.strictEqual(a.status, 'ready', a.logs.join('\n'));
  assert.strictEqual(a.state.sitting, null, 'sitting dropped');
  assert.ok(a.logs.some((l) => SWITCH_READY.test(l)), a.logs.join('\n'));
  assert.ok(jobsSent(a).every((j) => j.t <= 30700), 'no motor job after the press');

  // after the motors are confirmed stopped, while only the session closes: the return has finished
  const b = outReady();
  b.at(25000, () => b.car.set({ beltDR: 1 }, b.t));
  seatPress(b, 'seatFA', 30950, 200);
  b.run(40000);
  assert.ok(b.logs.some((l) => /the seat switch: stop/.test(l)), b.logs.join('\n'));
  assert.strictEqual(b.status, 'ready', b.logs.join('\n'));
  assert.strictEqual(b.state.sitting, null, 'sitting dropped');
  assert.strictEqual(b.state.returned, null, 'not remembered in returned');
  assert.ok(Math.abs(b.seat().SLV - 33000) <= TOLERANCE, 'at the sitting position');
  assert.deepStrictEqual(b.persists.map((p) => p.value), [b.persists[0].value, { automatic: true }], 'state cleared');
});

test('a press while the session closes after a return whose rearward rest was held: ready where the seat is, ' +
  'nothing resumed', () => {
  const h = outReady();
  // the seat moved forward while out, so the return needs a rearward drive, which waits while the car rolls
  h.at(15000, () => h.car.seatSwitch('SLV', 1, h.t, 9000));
  h.at(25000, () => h.car.set({ cond: READY }, h.t));
  h.at(25050, () => h.car.set({ gear: D, speedKmh: 8 }, h.t));
  let t = 25050;
  while (t < 30000 && !(h.state.motion && h.state.motion.phase === 'close')) h.run(t += 10);
  assert.ok(h.state.motion && h.state.motion.phase === 'close', 'the session is closing: ' + h.logs.join('\n'));
  assert.strictEqual(h.state.motion.axes.SLV.held, true, 'the rearward rest is held');
  h.car.set({ seatFA: true }, h.t);
  h.at(t + 300, () => h.car.set({ seatFA: false }, h.t));
  h.at(35000, () => h.car.set({ gear: P, speedKmh: 0 }, h.t));
  h.run(50000);
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.sitting, null, 'sitting dropped');
  assert.ok(h.logs.some((l) => SWITCH_READY.test(l)), h.logs.join('\n'));
  assert.ok(jobsSent(h).every((j) => j.t < 25000), 'nothing moved: ' + JSON.stringify(jobsSent(h)));
});

test('a press of the switch signal during a failing move stops it without a retry or a Fault count, nothing learned', () => {
  const h = standingInP();
  switchOffAt(h, 1000);
  h.at(2000, () => { h.car.o.silentGateway = true; });
  seatPress(h, 'seatFA', 6000, 200);
  h.at(30000, () => { h.car.o.silentGateway = false; });
  h.run(45000);
  assert.ok(h.logs.some((l) => /the seat switch: stop/.test(l)), h.logs.join('\n'));
  assert.deepStrictEqual(tries(h).filter((t) => t > 6000), [], 'no try after the press: ' + tries(h));
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  assert.strictEqual(h.state.failures, 0, 'not counted towards Fault');
  assert.ok(!h.statuses.some((x) => /fault/.test(x)), h.statuses.join(' '));
  assert.strictEqual(h.state.sitting.SLV, 33000, 'sitting kept');
  assert.deepStrictEqual(h.state.learned, {}, 'nothing learned');
});

test('the seat switch signal stops the exit on any non-zero switch byte (forward too, any value); bytes 10-14, a ' +
  'short payload and an unknown byte 4-8 alone are no press', () => {
  const mid = '0000000000000000';
  const tail = '0101010101';
  ['01' + mid + '00' + tail, '03' + mid + '00' + tail, '04' + mid + '00' + tail,
    '00' + '0100000000000000' + '00' + tail,
    '00' + mid + '02' + tail,
    '00' + '0102030405060708' + '00' + tail].forEach((hex) => {
    const h = standingInP();
    switchOffAt(h, 1000);
    h.at(1800, () => h.input({ kind: 'line', line: 'ev 0xb512 0x8017 ' + hex }));
    h.run(15000);
    assert.ok(h.logs.some((l) => /the seat switch: stop/.test(l)), hex + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.status, 'out', hex);
    assert.strictEqual(h.state.sitting.SLV, 33000, hex + ': sitting kept');
  });
  ['00' + mid + '00' + '0202020202',
    '00' + mid + '00' + '0000000000',
    '00' + '0000000001000000' + '00' + tail,
    '00000000'].forEach((hex) => {
    const h = standingInP();
    switchOffAt(h, 1000);
    h.at(1800, () => h.input({ kind: 'line', line: 'ev 0xb512 0x8017 ' + hex }));
    h.run(15000);
    assert.ok(!h.logs.some((l) => /the seat switch/.test(l)), hex + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.status, 'out', hex);
    near(h, 'SLV', 32800, hex);
  });
  // the passenger's own signal stops only the passenger's exit, for bytes 0-3 and 9 (both values)
  [[[0, 1]], [[0, 2]], [[1, 1]], [[1, 2]], [[2, 1]], [[2, 2]], [[3, 1]], [[3, 2]], [[9, 1]], [[9, 2]]].forEach((pairs) => {
    const h = passengerHarness();
    h.run(1000);
    h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
    seatSignal(h, 'passenger', pairs, 2300, 200);
    h.run(12000);
    const stop = stopAfter(h, 2300);
    assert.ok(stop && stop.t - 2300 <= 300, JSON.stringify(pairs) + ': passenger STOP at once (' +
      (stop && stop.t - 2300) + ' ms)');
    assert.strictEqual(h.pstatus.split(':')[0], 'out', JSON.stringify(pairs) + ': ' + h.logs.join('\n'));
    assert.ok(h.logs.some((l) => /^\d+ passenger: the seat switch: stop/.test(l)), JSON.stringify(pairs) + ': ' + h.logs.join('\n'));
    assert.ok(jobsSent(h).every((j) => j.t <= 2300), JSON.stringify(pairs) + ': no passenger motor job after the press');
    assert.strictEqual(h.state.passenger.sitting.SLV, 33000, JSON.stringify(pairs) + ': sitting kept');
    assert.strictEqual(h.seat('driver').SLV, 33000, JSON.stringify(pairs) + ': driver untouched');
    assertMotorsStopped(h);
  });
  // an unknown value (only byte 5 non-zero) is no press for either seat: the exit goes on
  const u = passengerHarness();
  u.run(1000);
  u.at(1500, () => u.car.set({ beltPS: 0 }, u.t));
  seatSignal(u, 'passenger', [[5, 1]], 1800, 200);
  u.run(12000);
  assert.ok(!u.logs.some((l) => /seat switch/.test(l)), 'passenger unknown byte 5: ' + u.logs.join('\n'));
  assert.strictEqual(u.pstatus.split(':')[0], 'out', u.logs.join('\n'));
  assert.ok(Math.abs(u.seat('passenger').SLV - 32800) <= TOLERANCE, 'passenger unknown byte 5: ' + u.seat('passenger').SLV);
  const d = standingInP();
  switchOffAt(d, 1000);
  seatSignal(d, 'driver', [[5, 1]], 1800, 200);
  d.run(15000);
  assert.ok(!d.logs.some((l) => /seat switch/.test(l)), 'driver unknown byte 5: ' + d.logs.join('\n'));
  assert.strictEqual(d.status, 'out', d.logs.join('\n'));
  near(d, 'SLV', 32800, 'driver unknown byte 5');
});

test('the seat switch subscription is optional: refused or never answered, easy exit still becomes ready and the ' +
  'position fallback catches a tap; when the signal is quiet the fallback still works', () => {
  [{ what: 'refused', car: { refuseSubs: ['0xb512'] } },
    { what: 'never answered', car: { silentSubs: ['0xb512'] } },
    { what: 'quiet', car: { quiet: ['seat'] } }].forEach((c) => {
    const h = standingInP({ car: Object.assign({ car: { cond: DRIVING, gear: P, speedKmh: 0 } }, c.car) });
    h.run(1000);
    assert.deepStrictEqual(h.statuses, ['starting', 'ready'], c.what + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.status, 'ready', c.what);
    if (c.what === 'refused') assert.ok(h.logs.some((l) => /subscribe seat.*subscription refused/.test(l)), h.logs.join('\n'));
    else assert.ok(!h.logs.some((l) => /subscribe seat|subscription is optional/.test(l)), c.what + ': ' + h.logs.join('\n'));
    switchOffAt(h, 1000);
    h.at(2500, () => h.car.seatSwitch('SLV', 1, h.t, 1500));
    h.run(15000);
    assert.strictEqual(h.status, 'out', c.what + ': ' + h.logs.join('\n'));
    // a forward tap with no switch signal heard reads, by positions, as a fold
    assert.ok(h.logs.some((l) => STOPPED_BY_ITSELF.test(l)), c.what + ': the fallback caught it: ' + h.logs.join('\n'));
    assert.ok(!h.logs.some((l) => /end stop/.test(l)), c.what + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.persists[0].value.sitting.SLV, 33000, c.what + ': sitting kept');
  });
});

test('after a sleep or a helper restart the held switch is unknown again: an old held does not block forever', () => {
  // sleep, with the signal quiet after the wake (no fresh seat event)
  const h = outReady();
  h.at(22000, () => h.car.set({ seatFA: true }, h.t));
  h.run(23000);
  h.car.quiet(['seat'], true);
  h.at(23500, () => h.car.set({ seatFA: false }, h.t));
  h.sleep(24000, 3600 * 1000);
  h.at(24000 + 1000 + 500, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(50000);
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned after the sleep: ' + h.seat().SLV);
  assert.strictEqual(h.status, 'ready');
  // helper going down and coming up with the signal still quiet
  const r = outReady();
  r.at(22000, () => r.car.set({ seatMem1: true }, r.t));
  r.run(23000);
  r.car.quiet(['seat'], true);
  r.input({ kind: 'helper', up: false });
  r.input({ kind: 'helper', up: true });
  r.at(23500, () => r.car.set({ seatMem1: false }, r.t));
  r.at(25000, () => r.car.set({ beltDR: 1 }, r.t));
  r.run(40000);
  assert.ok(Math.abs(r.seat().SLV - 33000) <= TOLERANCE, 'returned after the helper restart: ' + r.seat().SLV);
  assert.strictEqual(r.status, 'ready');
});

// --- memory 1 resets the remembered sitting position ------------------------------------------------------------

// A return that lands 3 counts short of the sitting position (the core assumes a coast of 9, the car coasts 6).
function shortReturn(seatSLV, opts) {
  const o = opts || {};
  const car = { coastCounts: 6, quiet: o.quiet || [],
    car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0 } };
  if (seatSLV !== undefined) car.seat = { SLV: seatSLV };
  const h = new Harness({ core: { saved: { automatic: true }, motion: { coastCounts: 9 } }, settings: o.settings, car: car });
  h.run(1000);
  switchOffAt(h, 1500);
  h.run(10000);
  h.at(12000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(22000);
  return h;
}

test('memory 1: a return lands 3 counts short, memory 1 moves the seat 2 counts from the landing: the next exit ' +
  'takes the new place and the return aims there', () => {
  [1, 2].forEach((button) => {
    const what = 'memory ' + button;
    const h = shortReturn();
    assert.strictEqual(h.status, 'ready');
    assert.strictEqual(h.seat().SLV, 32997, what + ': 3 short of 33000: ' + h.seat().SLV);
    assert.deepStrictEqual(h.state.returned, { sitting: { SLV: 33000 }, pos: { SLV: 32997 } });
    seatSignal(h, 'driver', [[9, button]], 23000, 200);
    h.at(23000, () => h.car.driveTo('SLV', 32995, h.t));       // memory 1 or 2, 2 counts from the landing
    h.run(25000);
    assert.strictEqual(h.seat().SLV, 32995, what + ' put the seat at 32995: ' + h.seat().SLV);
    assert.ok(h.logs.some((l) => l.indexOf(what + ' pressed: the remembered sitting position is dropped') >= 0),
      what + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.state.returned, null, what + ': the remembered sitting position is dropped');
    h.at(26000, () => h.car.set({ cond: DRIVING }, h.t));
    h.run(27000);
    switchOffAt(h, 27000);
    h.run(35000);
    assert.strictEqual(h.status, 'out', what);
    assert.strictEqual(h.state.sitting.SLV, 32995, what + ': the exit takes the seat\'s real position');
    assert.strictEqual(h.persists[h.persists.length - 1].value.sitting.SLV, 32995, what + ': and persists it');
    h.at(36000, () => h.car.set({ beltDR: 0 }, h.t));
    h.at(37000, () => h.car.set({ beltDR: 1 }, h.t));
    h.run(48000);
    assert.ok(h.logs.some((l) => /move SLV \d+ -> 32995$/.test(l)), what + ': the return aims at 32995: ' + h.logs.join('\n'));
    assert.strictEqual(h.status, 'ready', what);
  });
});

test('visit 7 M9-M11: sitting 33090, a return lands 33087, memory 1 puts the seat at 33085 twice in a row; the ' +
  'next returns aim at 33085 both times', () => {
  [1, 2].forEach((button) => {
    const what = 'memory ' + button;
    const h = shortReturn(33090);
    assert.strictEqual(h.seat().SLV, 33087, what + ': M9 ended 3 short: ' + h.seat().SLV);
    function memoryTo33085(t) {
      seatSignal(h, 'driver', [[9, button]], t, 200);
      h.at(t, () => h.car.driveTo('SLV', 33085, h.t));
    }
    memoryTo33085(23000);
    h.at(24000, () => h.car.set({ cond: DRIVING }, h.t));
    h.run(25000);
    assert.strictEqual(h.seat().SLV, 33085, what + ' put the seat at 33085');
    switchOffAt(h, 25000);
    h.run(33000);
    assert.strictEqual(h.status, 'out', what);
    assert.strictEqual(h.state.sitting.SLV, 33085, what + ': M10 exit sitting');
    h.at(34000, () => h.car.set({ beltDR: 0 }, h.t));
    h.at(35000, () => h.car.set({ beltDR: 1 }, h.t));
    h.run(46000);
    assert.strictEqual(h.status, 'ready', what);
    near(h, 'SLV', 33085, what + ': M10 return');
    memoryTo33085(47000);
    h.at(48000, () => h.car.set({ cond: DRIVING }, h.t));
    h.run(49000);
    assert.strictEqual(h.seat().SLV, 33085, what + ' put the seat at 33085 again');
    switchOffAt(h, 49000);
    h.run(57000);
    assert.strictEqual(h.status, 'out', what);
    assert.strictEqual(h.state.sitting.SLV, 33085, what + ': M11 exit sitting');
    h.at(58000, () => h.car.set({ beltDR: 0 }, h.t));
    h.at(59000, () => h.car.set({ beltDR: 1 }, h.t));
    h.run(70000);
    assert.strictEqual(h.status, 'ready', what);
    const aims = h.logs.filter((l) => /move SLV \d+ -> 33085$/.test(l));
    assert.strictEqual(aims.length, 2, what + ': aimed at 33085 both times: ' +
      h.logs.filter((l) => /move SLV/.test(l)).join('\n'));
  });
});

test('memory 1 first heard held (no edge) also drops the remembered sitting position', () => {
  [1, 2].forEach((button) => {
    const what = 'memory ' + button;
    const h = shortReturn(undefined, { quiet: ['seat'] });
    assert.strictEqual(h.seat().SLV, 32997, what);
    assert.ok(h.state.returned, what + ': remembered after the short return');
    const seatLine = (mem) => 'ev 0xb512 0x8017 00' + '0000000000000000' + (mem ? '0' + mem : '00') + '0101010101';
    h.at(23000, () => h.car.driveTo('SLV', 32995, h.t));
    h.at(23000, () => h.input({ kind: 'line', line: seatLine(button) }));
    h.run(23500);
    assert.strictEqual(h.state.returned, null, what + ': dropped when first heard held');
    assert.ok(h.logs.some((l) => l.indexOf(what + ' pressed: the remembered sitting position is dropped') >= 0),
      what + ': ' + h.logs.join('\n'));
    h.at(23600, () => h.input({ kind: 'line', line: seatLine(null) }));
    h.at(24000, () => h.car.set({ cond: DRIVING }, h.t));
    h.run(25000);
    switchOffAt(h, 25000);
    h.run(33000);
    assert.strictEqual(h.status, 'out', what);
    assert.strictEqual(h.state.sitting.SLV, 32995, what + ': the next exit takes 32995');
  });
});

test('a memory 1 press during an exit keeps that exit\'s true sitting position (after its first read) and drops ' +
  'the memory for later exits', () => {
  [1, 2].forEach((button) => {
    const what = 'memory ' + button;
    const h = shortReturn();
    assert.strictEqual(h.seat().SLV, 32997, what);
    assert.ok(h.state.returned, what + ': remembered after the short return');
    h.at(23000, () => h.car.set({ cond: DRIVING }, h.t));
    h.run(25000);
    switchOffAt(h, 25000);
    seatSignal(h, 'driver', [[9, button]], 27000, 200);       // mid-exit, after the first read (the move starts ~25.4 s)
    h.run(34000);
    assert.ok(h.logs.some((l) => /the seat switch: stop/.test(l)), what + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.status, 'out', what);
    assert.strictEqual(h.state.sitting.SLV, 33000, what + ': the exit kept the true sitting position');
    assert.strictEqual(h.persists[h.persists.length - 1].value.sitting.SLV, 33000, what + ': and persisted it');
    assert.strictEqual(h.state.returned, null, what + ': but the memory is dropped for later exits');
  });
});

test('a fore-aft switch press without seat movement does not drop the remembered sitting position', () => {
  const h = shortReturn();
  assert.strictEqual(h.seat().SLV, 32997);
  seatPress(h, 'seatFA', 23000, 200);
  h.run(24000);
  assert.strictEqual(h.seat().SLV, 32997, 'the seat stayed at the landing');
  assert.ok(h.state.returned, 'still remembered');
  h.at(24000, () => h.car.set({ cond: DRIVING }, h.t));
  h.run(25000);
  switchOffAt(h, 25000);
  h.run(33000);
  assert.strictEqual(h.status, 'out');
  assert.strictEqual(h.state.sitting.SLV, 33000, 'the original sitting position is kept');
  assert.strictEqual(h.persists[h.persists.length - 1].value.sitting.SLV, 33000, 'and persisted');

  // the passenger's byte 9 is only a press (stops the passenger seat): it never drops the driver's remembered position
  const ps = { enabled: true, exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null };
  const p = shortReturn(undefined, { settings: { passenger: ps } });
  assert.strictEqual(p.seat().SLV, 32997);
  assert.ok(p.state.returned, 'driver memory remembered after the short return');
  seatSignal(p, 'passenger', [[9, 1]], 23000, 200);
  p.run(24000);
  assert.ok(p.state.returned, 'the driver\'s remembered sitting position is kept after a passenger byte 9 press');
  assert.ok(!p.logs.some((l) => /pressed: the remembered sitting position is dropped/.test(l)), p.logs.join('\n'));
});

test('a memory 1 press during a return drops any remembered sitting position and never sets one', () => {
  [1, 2].forEach((button) => {
    const what = 'memory ' + button;
    const h = shortReturn();
    assert.strictEqual(h.seat().SLV, 32997, what);
    assert.ok(h.state.returned, what + ': remembered before the press');
    h.at(23000, () => h.car.set({ cond: DRIVING }, h.t));
    h.run(25000);
    switchOffAt(h, 25000);
    h.run(33000);
    assert.strictEqual(h.status, 'out', what);
    h.at(34000, () => h.car.set({ beltDR: 0 }, h.t));
    h.at(35000, () => h.car.set({ beltDR: 1 }, h.t));
    seatSignal(h, 'driver', [[9, button]], 36500, 200);     // mid-return
    h.run(48000);
    assert.ok(h.logs.some((l) => /the seat switch: stop/.test(l)), what + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.state.returned, null, what + ': no remembered sitting position after the press');
    assert.strictEqual(h.status, 'ready', what);
  });
});

test('a memory 1 press after a return\'s motors were confirmed stopped, while the session closes, leaves no ' +
  'remembered sitting position', () => {
  [1, 2].forEach((button) => {
    const what = 'memory ' + button;
    const h = shortReturn();
    assert.strictEqual(h.seat().SLV, 32997, what);
    assert.ok(h.state.returned, what + ': remembered after the first short return');
    h.at(23000, () => h.car.set({ cond: DRIVING }, h.t));
    h.run(25000);
    switchOffAt(h, 25000);
    h.run(33000);
    h.at(34000, () => h.car.set({ beltDR: 0 }, h.t));
    h.at(35000, () => h.car.set({ beltDR: 1 }, h.t));
    let t = 35000;
    while (t < 50000 && !(h.state.motion && h.state.motion.phase === 'close')) h.run(t += 10);
    assert.ok(h.state.motion && h.state.motion.phase === 'close', what + ': the session is closing: ' + h.logs.join('\n'));
    const at = h.t;
    h.car.set({ seatDR: [[9, button]] }, h.t);
    h.at(at + 300, (hh) => hh.car.set({ seatDR: null }, hh.t));
    h.run(60000);
    assert.strictEqual(h.status, 'ready', what + ': ' + h.logs.join('\n'));
    assert.strictEqual(h.state.sitting, null, what);
    assert.strictEqual(h.state.returned, null, what + ': no remembered sitting position');
  });
});

// --- driver profile change ----------------------------------------------------------------------------------------

// A driver seat in P, driving, with an optional active profile number heard on subscribe (null/undefined: none).
function profileInP(profile, opts) {
  const carState = { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0 };
  if (profile !== null && profile !== undefined) carState.profile = profile;
  return standingInP(Object.assign({}, opts, { car: { car: carState } }));
}

test('profile change while Out: exit on profile 0, a change to 10, then switch-on and buckle move nothing, Idle and the sitting position dropped from the saved state', () => {
  const h = profileInP(0);
  h.run(1000);
  switchOffAt(h, 2000);
  h.run(10000);
  assert.strictEqual(h.status, 'out');
  const jobs = h.car.jobs.length;
  h.at(11000, () => h.car.set({ profile: 10 }, h.t));
  h.at(12000, () => h.car.set({ cond: READY }, h.t));
  h.at(13000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(25000);
  assert.strictEqual(h.car.jobs.length, jobs, 'no motor job after the exit');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.phase, 'idle');
  assert.strictEqual(h.state.sitting, null);
  assert.deepStrictEqual(h.persists[h.persists.length - 1].value, { automatic: true }, 'no sitting in the last persist');
});

test('profile change to 10 and back to 0 while Out: the return stays cancelled', () => {
  const h = profileInP(0);
  h.run(1000);
  switchOffAt(h, 1500);
  h.run(10000);
  assert.strictEqual(h.status, 'out');
  const jobs = h.car.jobs.length;
  h.at(11000, () => h.car.set({ profile: 10 }, h.t));
  h.at(11500, () => h.car.set({ profile: 0 }, h.t));
  h.at(12000, () => h.car.set({ cond: READY }, h.t));
  h.at(13000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(25000);
  assert.strictEqual(h.car.jobs.length, jobs, 'no motor job after the exit');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.sitting, null);
  assert.deepStrictEqual(h.persists[h.persists.length - 1].value, { automatic: true });
});

test('profile change while Out cancels the return: the switch-on and the buckle after it move nothing', () => {
  const h = profileInP(0);
  h.run(1000);
  switchOffAt(h, 1500);
  h.run(10000);
  assert.strictEqual(h.status, 'out');
  const jobs = h.car.jobs.length;
  h.at(11000, () => h.car.set({ profile: 10 }, h.t));
  h.at(12000, () => h.car.set({ cond: READY }, h.t));
  h.at(13000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(25000);
  assert.strictEqual(h.car.jobs.length, jobs, 'no return job');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.sitting, null, 'sitting dropped');
});

test('profile change during the return: a STOP goes out promptly, the seat stops short, no further motor job and the sitting position is dropped', () => {
  const h = profileInP(0);
  h.run(1000);
  switchOffAt(h, 1000);
  h.run(10000);
  assert.strictEqual(h.status, 'out');
  h.at(12000, () => h.car.set({ beltDR: 1 }, h.t));       // return starts
  h.at(13000, () => h.car.set({ profile: 10 }, h.t));     // mid-return
  h.run(25000);
  const stop = stopAfter(h, 13000);
  assert.ok(stop && stop.t - 13000 <= 500, 'STOP within 500 ms (' + (stop && stop.t - 13000) + ' ms)');
  assert.ok(h.seat().SLV < 33000 - 10, 'stopped short of the sitting position: ' + h.seat().SLV);
  assert.ok(jobsSent(h).every((j) => j.t <= 13000), 'no motor job after the change (not tried again)');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.sitting, null);
  assert.deepStrictEqual(h.persists[h.persists.length - 1].value, { automatic: true });
  assertMotorsStopped(h);
});

test('profile change during the exit: the move stops, the sitting position is dropped and a later switch-on or buckle moves nothing', () => {
  const h = profileInP(0);
  h.run(1000);
  switchOffAt(h, 1000);
  h.at(2500, () => h.car.set({ profile: 10 }, h.t));      // mid-exit
  h.run(15000);
  const stop = stopAfter(h, 2500);
  assert.ok(stop && stop.t - 2500 <= 500, 'STOP within 500 ms (' + (stop && stop.t - 2500) + ' ms)');
  assert.ok(jobsSent(h).some((j) => j.t < 2500), 'the exit was moving before the change');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.sitting, null);
  assert.deepStrictEqual(h.persists[h.persists.length - 1].value, { automatic: true }, 'no sitting in the last persist');
  h.at(16000, () => h.car.set({ cond: READY }, h.t));
  h.at(17000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(30000);
  assert.strictEqual(h.status, 'ready');
  assert.ok(jobsSent(h).every((j) => j.t <= 2500), 'nothing moves later');
  assert.deepStrictEqual(h.persists[h.persists.length - 1].value, { automatic: true });
});

test('profile 14, 15 or no number at all between exit and return: the return runs as today', () => {
  [{ what: '14', start: 0, change: 14 }, { what: '15', start: 0, change: 15 }, { what: 'no number', start: null }].forEach((c) => {
    const h = profileInP(c.start);
    h.run(1000);
    switchOffAt(h, 1500);
    h.run(10000);
    assert.strictEqual(h.status, 'out', c.what);
    if (c.change !== undefined) h.at(11000, () => h.car.set({ profile: c.change }, h.t));
    h.at(12000, () => h.car.set({ beltDR: 1 }, h.t));
    h.run(25000);
    near(h, 'SLV', 33000, c.what + ': the return runs as today');
    assert.strictEqual(h.status, 'ready', c.what + ': ' + h.logs.join('\n'));
  });
});

test('persistence: the exit saves profile 0, a restart with it cancels on a change to 10; an older saved state without profile still returns after 10; a matching 0 still returns', () => {
  const a = profileInP(0);
  a.run(1000);
  switchOffAt(a, 1500);
  a.run(10000);
  assert.strictEqual(a.status, 'out');
  const saved = JSON.parse(JSON.stringify(a.persists[a.persists.length - 1].value));
  assert.strictEqual(saved.profile, 0, 'the exit persists profile 0');
  assert.ok(saved.sitting && saved.out, 'with the sitting and out positions');

  // a saved state with profile 0 restores it; a change to 10 while Out cancels the return
  const b = new Harness({ core: { saved: saved },
    car: { seat: { SLV: saved.out.SLV }, car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0 } } });
  b.run(1000);
  assert.strictEqual(b.status, 'out');
  b.at(1500, () => b.car.set({ profile: 10 }, b.t));
  b.at(3000, () => b.car.set({ cond: READY }, b.t));
  b.at(4000, () => b.car.set({ beltDR: 1 }, b.t));
  b.run(15000);
  assert.deepStrictEqual(b.car.jobs, [], 'no return after the restored profile changed');
  assert.strictEqual(b.status, 'ready', b.logs.join('\n'));

  // an older saved state without profile still returns when 10 is heard
  const old = { automatic: true, sitting: { SLV: 33000 }, out: { SLV: 32800 } };
  const c = new Harness({ core: { saved: old },
    car: { seat: { SLV: 32800 }, car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0 } } });
  c.run(1000);
  assert.strictEqual(c.status, 'out');
  c.at(1500, () => c.car.set({ profile: 10 }, c.t));
  c.at(3000, () => c.car.set({ beltDR: 1 }, c.t));
  c.run(25000);
  near(c, 'SLV', 33000, 'an older saved state without profile still returns');
  assert.strictEqual(c.status, 'ready', c.logs.join('\n'));

  // a saved state with profile 0 and the number 0 heard still returns
  const matching = { automatic: true, sitting: { SLV: 33000 }, out: { SLV: 32800 }, profile: 0 };
  const d = new Harness({ core: { saved: matching },
    car: { seat: { SLV: 32800 }, car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, doorDR: 0, profile: 0 } } });
  d.run(1000);
  assert.strictEqual(d.status, 'out');
  d.at(1500, () => d.car.set({ beltDR: 1 }, d.t));
  d.run(20000);
  near(d, 'SLV', 33000, 'a matching profile still returns');
  assert.strictEqual(d.status, 'ready', d.logs.join('\n'));
});

test('no number heard at the exit start, 10 heard later while Out: the return runs as today', () => {
  const h = profileInP(null);
  h.run(1000);
  switchOffAt(h, 1500);
  h.run(10000);
  assert.strictEqual(h.status, 'out');
  assert.ok(!Object.prototype.hasOwnProperty.call(h.persists[0].value, 'profile'), 'no profile key when none was heard');
  h.at(11000, () => h.car.set({ profile: 10 }, h.t));
  h.at(12000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(25000);
  near(h, 'SLV', 33000, 'a late 10 without a saved profile still returns');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
});

test('a profile change does not cancel the passenger seat\'s return', () => {
  const h = passengerHarness({ carState: { profile: 0 } });
  h.run(1000);
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(9000);
  assert.strictEqual(h.pstatus.split(':')[0], 'out', h.logs.join('\n'));
  h.at(9500, () => h.car.set({ profile: 10 }, h.t));
  h.at(10000, () => h.car.set({ beltPS: 1 }, h.t));
  h.run(20000);
  assert.ok(Math.abs(h.seat('passenger').SLV - 33000) <= TOLERANCE, 'passenger returned: ' + h.seat('passenger').SLV);
  assert.strictEqual(h.pstatus.split(':')[0], 'ready', h.logs.join('\n'));
});

test('the profile subscription is optional: refused or never answered, easy exit still becomes ready and exits on a switch-off', () => {
  const profileSub = Proto.SUBS.filter((x) => x[0] === 'profile')[0];
  assert.ok(profileSub, 'SUBS has the profile subscription');
  assert.deepStrictEqual(profileSub, ['profile', '0x100b 1 1 4 0x8004', true]);
  [{ what: 'refused', car: { refuseSubs: ['0x100b'] } },
    { what: 'never answered', car: { silentSubs: ['0x100b'] } }].forEach((c) => {
    const h = standingInP({ car: Object.assign({ car: { cond: DRIVING, gear: P, speedKmh: 0 } }, c.car) });
    h.run(1000);
    assert.deepStrictEqual(h.statuses, ['starting', 'ready'], c.what + ': ' + h.logs.join('\n'));
    switchOffAt(h, 1000);
    h.run(10000);
    assert.strictEqual(h.status, 'out', c.what + ': ' + h.logs.join('\n'));
    assert.ok(Math.abs(h.seat().SLV - 32800) <= TOLERANCE, c.what + ': exited: ' + h.seat().SLV);
    assert.ok(h.car.jobs.length > 0, c.what + ': a motor job');
  });
});

test('signals: the driver profile number (0x100b 0x8004) is one byte, init null, 0a -> 10, 00 -> 0, 0e -> 14, an empty payload changes nothing', () => {
  const car = signals.init();
  assert.strictEqual(car.profile, null);
  const ev = (hex) => signals.onEvent(car, { type: 'ev', key: '0x100b 0x8004', hex: hex }, 0);
  ev('0a');
  assert.strictEqual(car.profile, 10);
  ev('00');
  assert.strictEqual(car.profile, 0);
  ev('0e');
  assert.strictEqual(car.profile, 14);
  ev('');
  assert.strictEqual(car.profile, 14, 'an empty payload changes nothing');
});

test('signals: the seat module\'s own positions (0xb512 0x800a driver, 0x8007 passenger) are 5 bytes, byte 1 ' +
  'fore-aft; a change of byte 1 keeps that seat busy for 2 s; unheard, the first value, a repeat or a change of byte 0 ' +
  'alone does not; a short payload changes nothing; no edges', () => {
  const car = signals.init();
  const ev = (key, hex, t) => signals.onEvent(car, { type: 'ev', key: key, hex: hex }, t);
  const busy = (seat, t) => signals.moduleBusy(car, seat, t);
  assert.ok(!busy('driver', 0) && !busy('passenger', 0), 'unheard: not busy');
  assert.strictEqual(signals.moduleIdleAt(car, 'driver'), null, 'unheard: no time');
  assert.deepStrictEqual(ev('0xb512 0x800a', '393bffffff', 100), []);
  assert.ok(!busy('driver', 100), 'the first value is no change');
  ev('0xb512 0x800a', '393bffffff', 1100);
  ev('0xb512 0x800a', '3a3bffffff', 1200);
  assert.ok(!busy('driver', 1200), 'a repeat, or byte 0 alone, is no change');
  assert.deepStrictEqual(ev('0xb512 0x800a', '3944ffffff', 2000), [], 'no edge');
  assert.ok(busy('driver', 2000) && busy('driver', 3999), 'busy for 2 s after the change');
  assert.ok(!busy('driver', 4000), 'not 2 s after it');
  assert.strictEqual(signals.moduleIdleAt(car, 'driver'), 4000);
  assert.ok(!busy('passenger', 2000), 'the driver\'s change does not make the passenger seat busy');
  ev('0xb512 0x8007', '3a15ffffff', 2100);
  ev('0xb512 0x8007', '3a1bffffff', 3000);
  assert.ok(busy('passenger', 4999) && !busy('passenger', 5000), 'the passenger seat, from its own change');
  ev('0xb512 0x800a', '39', 4500);
  assert.strictEqual(signals.moduleIdleAt(car, 'driver'), 4000, 'a short payload changes nothing');
  ev('0xb512 0x800a', '3944ffffff', 4600);
  assert.ok(!busy('driver', 4600), 'the short payload was no value: 44 again is no change');
});

test('signals: the Check Control list (0xb51b 0x801c) is 8 bytes with IDs in bytes 2-3, 4-5 and 6-7: 0117 the ' +
  'driver\'s backrest folded, 0118 the passenger\'s, in any slot; folded keeps that seat busy, and the 2 s also count ' +
  'from the fold going away; unheard is not folded; a short payload changes nothing; no edges', () => {
  const car = signals.init();
  const ev = (hex, t) => signals.onEvent(car, { type: 'ev', key: '0xb51b 0x801c', hex: hex }, t);
  const busy = (seat, t) => signals.moduleBusy(car, seat, t);
  assert.ok(!signals.folded(car, 'driver') && !signals.folded(car, 'passenger'), 'unheard: not folded');
  assert.deepStrictEqual(ev('00000000fffefffe', 0), []);
  assert.ok(!signals.folded(car, 'driver') && !busy('driver', 0), 'empty list: not folded, not busy');
  assert.deepStrictEqual(ev('0000000f0117fffe', 1000), [], 'no edge');
  assert.ok(signals.folded(car, 'driver') && !signals.folded(car, 'passenger'), 'the driver\'s 0117 in slot 2');
  assert.ok(busy('driver', 1000) && busy('driver', 600000), 'busy for as long as it is folded');
  assert.strictEqual(signals.moduleIdleAt(car, 'driver'), Infinity);
  assert.ok(!busy('passenger', 1000));
  ev('00000118000efffe', 2000);
  assert.ok(!signals.folded(car, 'driver') && signals.folded(car, 'passenger'), 'the passenger\'s 0118 in slot 1');
  assert.ok(busy('driver', 3999) && !busy('driver', 4000), 'the driver\'s busy 2 s after the fold went away');
  ev('0000000f00420117', 5000);
  assert.ok(signals.folded(car, 'driver') && !signals.folded(car, 'passenger'), 'the driver\'s 0117 in slot 3');
  ev('000000', 6000);
  assert.ok(signals.folded(car, 'driver'), 'a short payload changes nothing');
  ev('0000000efffefffe', 7000);
  assert.ok(!signals.folded(car, 'driver') && busy('driver', 8999) && !busy('driver', 9000));
  ev('0000000efffefffe', 8000);
  assert.ok(!busy('driver', 9000), 'a repeat of the list without the fold is no new going away');
});

test('signals: the car stops updating the Check Control list once off, so a switch-off forgets a heard fold as if ' +
  'it went away then, and a list heard while off is ignored; the module\'s own positions still count', () => {
  const car = signals.init();
  const cc = (hex, t) => signals.onEvent(car, { type: 'ev', key: '0xb51b 0x801c', hex: hex }, t);
  const hex2 = (v) => ('0' + v.toString(16)).slice(-2);
  const cond = (c, t) => signals.onEvent(car, { type: 'ev', key: '0x1531 0x8002', hex: '0000000000' + hex2(c) + '02' }, t);
  const pos = (v, t) => signals.onEvent(car, { type: 'ev', key: '0xb512 0x8007', hex: '3a' + hex2(v) + 'ffffff' }, t);
  cond(DRIVING, 0);
  cc('00000118fffefffe', 1000);
  assert.ok(signals.folded(car, 'passenger'), 'folded, car on');
  cond(ENDING, 5000);
  assert.ok(!signals.folded(car, 'passenger'), 'forgotten at the switch-off');
  assert.ok(signals.moduleBusy(car, 'passenger', 6999) && !signals.moduleBusy(car, 'passenger', 7000),
    'the 2 s from the switch-off');
  cc('00000118fffefffe', 8000);
  assert.ok(!signals.folded(car, 'passenger') && !signals.moduleBusy(car, 'passenger', 8000), 'a list heard while off is ignored');
  pos(0x15, 9000);
  pos(0x20, 10000);
  assert.ok(signals.moduleBusy(car, 'passenger', 11999) && !signals.moduleBusy(car, 'passenger', 12000), 'positions count while off');
  cond(DRIVING, 20000);
  cc('00000118fffefffe', 20100);
  assert.ok(signals.folded(car, 'passenger'), 'heard again once on');
});

test('returned is cleared by a profile change: the same number heard again does not clear it, a change to 10 does', () => {
  const h = profileInP(0);
  h.run(1000);
  switchOffAt(h, 1500);
  h.run(10000);
  assert.strictEqual(h.status, 'out');
  h.at(11000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(22000);
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.ok(h.state.returned, 'the last return is remembered');
  h.at(23000, () => h.input({ kind: 'line', line: 'ev 0x100b 0x8004 00' }));
  h.run(23500);
  assert.ok(h.state.returned, 'hearing the same number again does not clear it');
  h.at(24000, () => h.car.set({ profile: 10 }, h.t));
  h.run(24500);
  assert.strictEqual(h.state.returned, null, 'a profile change clears the remembered last return');
  h.at(25000, () => h.input({ kind: 'line', line: 'ev 0x100b 0x8004 0a' }));
  h.run(25500);
  assert.strictEqual(h.state.returned, null, 'hearing the same number again does not');
});

test('a sleep and wake while Out with the same profile 0: profile 0 is resent at the wake, then a buckle returns ' +
  'the seat to the sitting position', () => {
  const h = profileInP(0);
  h.run(1000);
  switchOffAt(h, 1500);
  h.run(10000);
  assert.strictEqual(h.status, 'out');
  h.sleep(11000, 3600 * 1000);
  h.at(11000 + 1000 + 500, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(25000);
  assert.strictEqual(h.state.car.profile, 0, 'profile 0 heard again after the wake');
  near(h, 'SLV', 33000, 'returned after the wake with the same profile');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
});

test('profile change while easy exit is disabled (master off) and Out: the sitting position is dropped; master on ' +
  'again: ready (idle), a buckle moves nothing', () => {
  const h = profileInP(0);
  h.run(1000);
  switchOffAt(h, 1500);
  h.run(10000);
  assert.strictEqual(h.status, 'out');
  const jobs = h.car.jobs.length;
  h.at(11000, () => h.master(false));
  h.at(11500, () => h.car.set({ profile: 10 }, h.t));
  h.at(12500, () => h.master(true));
  h.run(14000);
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.phase, 'idle');
  assert.strictEqual(h.state.sitting, null);
  h.at(15000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(25000);
  assert.strictEqual(h.car.jobs.length, jobs, 'no motor job after the drop');
  assert.deepStrictEqual(h.persists[h.persists.length - 1].value, { automatic: true });
});

test('profile change arriving while the return is already stopping because the driver\'s door opened: the return ' +
  'is not resumed by the next buckle (sitting dropped)', () => {
  const h = profileInP(0);
  h.run(1000);
  switchOffAt(h, 1000);
  h.run(10000);
  assert.strictEqual(h.status, 'out');
  h.at(12000, () => h.car.set({ beltDR: 1 }, h.t));
  h.at(12500, () => h.car.set({ doorDR: 1 }, h.t));
  h.at(12550, () => h.car.set({ profile: 10 }, h.t));
  h.run(20000);
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.sitting, null);
  assert.ok(h.logs.some((l) => /stopped for the profile change/.test(l)), h.logs.join('\n'));
  const jobs = h.car.jobs.length;
  h.at(21000, () => h.car.set({ doorDR: 0 }, h.t));
  h.at(22000, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(23000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(40000);
  assert.strictEqual(h.car.jobs.length, jobs, 'no motor job on the next buckle');
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.deepStrictEqual(h.persists[h.persists.length - 1].value, { automatic: true });
  assertMotorsStopped(h);
});

test('profile change while the return waits for the driver\'s door to shut: the wait is forgotten, shutting ' +
  'the door moves nothing', () => {
  const h = standingInPBuckled({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0, profile: 0 } } });
  h.run(500);
  outAndBackIn(h, { shut: false });
  h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(30000);
  assert.strictEqual(h.status, WAITS, h.logs.join('\n'));
  const jobs = h.car.jobs.length;
  h.at(31000, () => h.car.set({ profile: 10 }, h.t));
  h.run(32000);
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.ok(h.logs.some((l) => /profile change/.test(l) && /door/.test(l)), 'the wait is forgotten for the profile change');
  h.at(33000, () => h.car.set({ doorDR: 0 }, h.t));
  h.run(45000);
  assert.strictEqual(h.car.jobs.length, jobs, 'no motor job when the door shuts');
  assert.strictEqual(h.status, 'ready');
});

// --- the passenger seat ------------------------------------------------------------------------------------------

function passengerHarness(o) {
  const opts = o || {};
  const ps = Object.assign({ enabled: true, exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null },
    opts.passenger);
  const settings = Object.assign({ enabled: opts.driver === true, rearBlock: true, passenger: ps },
    opts.settings);
  if (opts.settings && opts.settings.passenger) settings.passenger = Object.assign({}, ps, opts.settings.passenger);
  const carState = Object.assign({ cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, beltPS: 1, beltRL: 0, beltRR: 0,
    occPS: 3, doorDR: 0, doorPS: 0 }, opts.carState);
  const sim = Object.assign({ car: carState }, opts.sim);
  if (opts.seat) sim.seat = opts.seat;
  if (opts.passengerSeat) sim.passengerSeat = opts.passengerSeat;
  const c = Object.assign({ saved: { automatic: true } }, opts.core);
  if (opts.motion) c.motion = opts.motion;
  return new Harness({ core: c, settings: settings, car: sim });
}

test('passenger: unbuckling while standing starts the exit, with the car on or off; the driver seat stays put', () => {
  [{ on: true, cond: DRIVING }, { on: false, cond: RESIDING }].forEach((c) => {
    const h = passengerHarness({ carState: { cond: c.cond } });
    h.run(1000);
    h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
    h.run(9000);
    assert.strictEqual(h.pstatus.split(':')[0], 'out', String(c.on) + ': ' + h.logs.join('\n'));
    assert.ok(Math.abs(h.seat('passenger').SLV - 32800) <= TOLERANCE, String(c.on) + ': passenger out: ' +
      h.seat('passenger').SLV);
    assert.strictEqual(h.seat('driver').SLV, 33000, String(c.on) + ': driver untouched');
    assert.strictEqual(h.state.passenger.sitting.SLV, 33000, String(c.on) + ': sitting kept');
    assert.ok(h.logs.some((l) => /move SLV 33000 -> 32800/.test(l)), String(c.on) + ': ' + h.logs.join('\n'));
    assertMotorsStopped(h);
  });
});

test('passenger: unbuckling while not standing waits for standing, then exits; a new buckle drops the wait', () => {
  const h = passengerHarness({ carState: { gear: D, speedKmh: 0 } });
  h.run(1000);
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(4000);
  assert.deepStrictEqual(h.car.jobs, [], 'not standing: nothing moves');
  assert.strictEqual(h.state.passenger.pendingExit, true, 'the exit waits');
  h.at(5000, () => h.car.set({ gear: P }, h.t));
  h.run(12000);
  assert.ok(Math.abs(h.seat('passenger').SLV - 32800) <= TOLERANCE, 'exited once standing: ' + h.seat('passenger').SLV);
  assert.strictEqual(h.pstatus.split(':')[0], 'out');

  const r = passengerHarness({ carState: { gear: D, speedKmh: 0 } });
  r.run(1000);
  r.at(1500, () => r.car.set({ beltPS: 0 }, r.t));
  r.run(2500);
  assert.strictEqual(r.state.passenger.pendingExit, true);
  r.at(3000, () => r.car.set({ beltPS: 1 }, r.t));
  r.at(4000, () => r.car.set({ gear: P }, r.t));
  r.run(12000);
  assert.deepStrictEqual(r.car.jobs, [], 'buckled again: the waiting exit is dropped');
  assert.strictEqual(r.state.passenger.pendingExit, false);
  assert.strictEqual(r.pstatus.split(':')[0], 'ready');

  // a held passenger switch when the waiting exit would start: no exit, the wait is dropped
  const s = passengerHarness({ carState: { gear: D, speedKmh: 0 } });
  s.run(1000);
  s.at(1500, () => s.car.set({ beltPS: 0 }, s.t));
  s.run(2500);
  assert.strictEqual(s.state.passenger.pendingExit, true, 'the exit waits for standing');
  s.at(2800, () => s.car.set({ seatPS: [[2, 1]] }, s.t));
  s.at(3000, () => s.car.set({ gear: P }, s.t));
  s.run(9000);
  assert.deepStrictEqual(s.car.jobs, [], 'passenger switch held: no exit');
  assert.strictEqual(s.state.passenger.pendingExit, false, 'the waiting exit is dropped');
  assert.strictEqual(s.pstatus.split(':')[0], 'ready');
  assert.ok(s.logs.some((l) => /passenger: unbuckled while standing, the seat switch held: no exit/.test(l)), s.logs.join('\n'));
  s.at(9500, () => s.car.set({ seatPS: null }, s.t));
  s.run(10000);
  assert.deepStrictEqual(s.car.jobs, [], 'release alone starts nothing');
  s.at(10500, () => s.car.set({ beltPS: 1 }, s.t));
  s.at(11000, () => s.car.set({ beltPS: 0 }, s.t));
  s.run(20000);
  assert.ok(Math.abs(s.seat('passenger').SLV - 32800) <= TOLERANCE, 'the next unbuckling exits: ' + s.seat('passenger').SLV);
  assert.strictEqual(s.pstatus.split(':')[0], 'out');
});

test('passenger: an empty seat, occupancy not heard as occupied, or a rear-right block at standing drops the waiting exit', () => {
  [{ what: 'empty', patch: { occPS: 0 } }, { what: 'no sensor', patch: { occPS: 4 } }].forEach((c) => {
    const h = passengerHarness({ carState: { gear: D, speedKmh: 0 } });
    h.run(1000);
    h.at(1500, () => h.car.set(Object.assign({ beltPS: 0 }, c.patch), h.t));
    h.run(2500);
    h.at(3000, () => h.car.set({ gear: P }, h.t));
    h.run(12000);
    assert.deepStrictEqual(h.car.jobs, [], c.what + ': no exit');
    assert.strictEqual(h.state.passenger.pendingExit, false, c.what);
    assert.strictEqual(h.pstatus.split(':')[0], 'ready', c.what);
  });
  const h = passengerHarness({ carState: { gear: D, speedKmh: 0 } });
  h.run(1000);
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.at(2500, () => h.car.set({ beltRR: 1 }, h.t));
  h.at(3000, () => h.car.set({ gear: P }, h.t));
  h.run(12000);
  assert.deepStrictEqual(h.car.jobs, [], 'rear-right blocked: waiting exit dropped');
  assert.strictEqual(h.pstatus, 'blocked: rear passenger');
  assert.strictEqual(h.state.passenger.pendingExit, false);
});

test('passenger: a switch-off never starts the exit; a switch-on never returns it, but stops a running exit', () => {
  const h = passengerHarness({ carState: { cond: DRIVING }, driver: false });
  h.run(1000);
  switchOffAt(h, 1500);
  h.run(10000);
  assert.deepStrictEqual(h.car.jobs, [], 'switch-off starts nothing for the passenger');
  assert.strictEqual(h.pstatus.split(':')[0], 'ready');
  // start an exit while off, then switch on in the middle
  h.at(11000, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(12500);
  assert.strictEqual(h.state.passenger.phase, 'exiting');
  h.at(13000, () => h.car.set({ cond: READY }, h.t));
  h.run(20000);
  assert.strictEqual(h.pstatus.split(':')[0], 'out', h.logs.join('\n'));
  assert.ok(h.logs.some((l) => /passenger: switched on during the exit: stop/.test(l)), h.logs.join('\n'));
  assert.strictEqual(h.state.passenger.sitting.SLV, 33000, 'sitting kept');
  const jobs = h.car.jobs.length;
  h.at(21000, () => h.car.set({ beltPS: 1 }, h.t));        // new buckle while out, door shut
  h.run(23000);
  // the new buckle returns it; a switch-on alone never returns it
  assert.ok(h.car.jobs.length > jobs, 'the buckle returned it');
  const r = passengerHarness({ carState: { cond: ENDING }, driver: false });
  r.run(1000);
  r.at(1500, () => r.car.set({ beltPS: 0 }, r.t));
  r.run(9000);
  assert.strictEqual(r.pstatus.split(':')[0], 'out');
  const before = r.car.jobs.length;
  r.at(10000, () => r.car.set({ cond: DRIVING }, r.t));
  r.run(16000);
  assert.strictEqual(r.car.jobs.length, before, 'a switch-on never returns the passenger seat');
  assert.strictEqual(r.pstatus.split(':')[0], 'out');
});

test('passenger: a new buckle returns only with the passenger door shut; the door opening stops the return', () => {
  const h = passengerHarness();
  h.run(1000);
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(9000);
  assert.strictEqual(h.pstatus.split(':')[0], 'out');
  const jobs = h.car.jobs.length;
  h.at(10000, () => h.car.set({ doorPS: 1 }, h.t));
  h.at(10500, () => h.car.set({ beltPS: 1 }, h.t));
  h.run(15000);
  assert.strictEqual(h.car.jobs.length, jobs, 'door open at the buckle: no return');
  assert.strictEqual(h.pstatus.split(':')[0], 'out');
  // new buckle with the door shut returns; opening the door mid-return stops it
  h.at(16000, () => h.car.set({ beltPS: 0 }, h.t));
  h.at(16500, () => h.car.set({ doorPS: 0 }, h.t));
  h.at(17000, () => h.car.set({ beltPS: 1 }, h.t));
  h.at(18500, () => h.car.set({ doorPS: 1 }, h.t));
  h.run(22000);
  assert.strictEqual(h.pstatus.split(':')[0], 'out', h.logs.join('\n'));
  assert.ok(h.logs.some((l) => /passenger: the passenger's door opened during the return: stop/.test(l)), h.logs.join('\n'));
  assert.strictEqual(h.state.passenger.sitting.SLV, 33000, 'sitting kept');
  assert.ok(h.seat('passenger').SLV < 33000 - 10, 'stopped short of the sitting position');
  // closing the door and buckling again returns it
  h.at(23000, () => h.car.set({ doorPS: 0 }, h.t));
  h.at(23500, () => h.car.set({ beltPS: 0 }, h.t));
  h.at(24000, () => h.car.set({ beltPS: 1 }, h.t));
  h.run(36000);
  assert.ok(Math.abs(h.seat('passenger').SLV - 33000) <= TOLERANCE, 'returned to 33000: ' + h.seat('passenger').SLV);
  assert.strictEqual(h.pstatus.split(':')[0], 'ready');

  // the passenger's own switch signal during the return stops it, ready where it stopped: bytes 0-3 both values and
  // byte 9
  [[[0, 1]], [[0, 2]], [[1, 1]], [[1, 2]], [[2, 1]], [[2, 2]], [[3, 1]], [[3, 2]], [[9, 1]], [[9, 2]]].forEach((pairs) => {
    const r = passengerHarness();
    r.run(1000);
    r.at(1500, () => r.car.set({ beltPS: 0 }, r.t));
    r.run(9000);
    assert.strictEqual(r.pstatus.split(':')[0], 'out', JSON.stringify(pairs) + ': out before the return');
    r.at(10000, () => r.car.set({ beltPS: 1 }, r.t));
    seatSignal(r, 'passenger', pairs, 11000, 600);
    r.run(20000);
    const stop = stopAfter(r, 11000);
    assert.ok(stop && stop.t - 11000 <= 300, JSON.stringify(pairs) + ': STOP at once (' + (stop && stop.t - 11000) + ' ms)');
    assert.ok(r.logs.some((l) => /^\d+ passenger: the seat switch: stop/.test(l)), JSON.stringify(pairs) + ': ' + r.logs.join('\n'));
    assert.ok(r.logs.some((l) => /^\d+ passenger: the seat switch during the return: ready$/.test(l)),
      JSON.stringify(pairs) + ': ' + r.logs.join('\n'));
    assert.ok(jobsSent(r).every((j) => j.t <= 11000), JSON.stringify(pairs) + ': no motor job after the press');
    assert.strictEqual(r.pstatus.split(':')[0], 'ready', JSON.stringify(pairs) + ': ' + r.logs.join('\n'));
    assert.strictEqual(r.state.passenger.sitting, null, JSON.stringify(pairs) + ': sitting dropped');
    assertMotorsStopped(r);
  });

  // a held passenger switch at its buckle return event: no return; after release, the next buckle returns it
  const s = passengerHarness();
  s.run(1000);
  s.at(1500, () => s.car.set({ beltPS: 0 }, s.t));
  s.run(9000);
  assert.strictEqual(s.pstatus.split(':')[0], 'out');
  const since = s.car.jobs.length;
  s.at(9500, () => s.car.set({ seatPS: [[0, 1]] }, s.t));
  s.at(10000, () => s.car.set({ beltPS: 1 }, s.t));
  s.run(12000);
  assert.strictEqual(s.car.jobs.length, since, 'no return job while held');
  assert.strictEqual(s.pstatus.split(':')[0], 'out');
  assert.strictEqual(s.state.passenger.sitting.SLV, 33000, 'sitting kept');
  assert.ok(s.logs.some((l) => /passenger: passenger buckled, the seat switch held: no return/.test(l)), s.logs.join('\n'));
  s.at(12500, () => s.car.set({ seatPS: null }, s.t));
  s.run(13000);
  assert.strictEqual(s.car.jobs.length, since, 'release alone does not return');
  s.at(13500, () => s.car.set({ beltPS: 0 }, s.t));
  s.at(14000, () => s.car.set({ beltPS: 1 }, s.t));
  s.run(24000);
  assert.ok(Math.abs(s.seat('passenger').SLV - 33000) <= TOLERANCE, 'next buckle returns: ' + s.seat('passenger').SLV);
  assert.strictEqual(s.pstatus.split(':')[0], 'ready');
});

test('passenger: rear-right blocks only the passenger and rear-left only the driver, including the remembered belt', () => {
  // rear-left does not block the passenger; rear-right does not block the driver
  const h = passengerHarness({ driver: true, carState: { beltRL: 1 } });
  h.run(1000);
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(9000);
  assert.strictEqual(h.pstatus.split(':')[0], 'out', 'rear-left does not block the passenger');
  const d = passengerHarness({ driver: true, carState: { beltRR: 1 } });
  d.run(1000);
  switchOffAt(d, 1500);
  d.run(9000);
  assert.strictEqual(d.status.split(':')[0], 'out', 'rear-right does not block the driver');
  assert.ok(d.car.jobs.some((j) => j.seat === 'driver' && j.dir !== 0), 'driver moved');
  // rear-right blocks the passenger, now and remembered
  const b = passengerHarness({ carState: { beltRR: 1 } });
  b.run(1000);
  b.at(1500, () => b.car.set({ beltPS: 0 }, b.t));
  b.run(9000);
  assert.deepStrictEqual(b.car.jobs, [], 'rear-right buckled: no passenger exit');
  assert.strictEqual(b.pstatus, 'blocked: rear passenger');
  const m = passengerHarness({ driver: false });
  m.run(1000);
  m.at(1500, () => m.car.set({ beltRR: 1 }, m.t));
  m.at(2000, () => m.car.set({ beltRR: 0 }, m.t));
  m.at(3000, () => m.car.set({ beltPS: 0 }, m.t));
  m.run(9000);
  assert.deepStrictEqual(m.car.jobs, [], 'remembered rear-right: no passenger exit');
  assert.strictEqual(m.pstatus, 'blocked: rear passenger');
  // the memory is per seat and persisted; a switch-on after the off clears it
  assert.strictEqual(m.persists[m.persists.length - 1].value.passenger.rearBelt, true, 'passenger memory persisted');
  assert.strictEqual(m.state.rearBelt, false, 'driver memory untouched');
});

test('each seat has its own "Disabled with rear passengers": the passenger\'s off moves the passenger seat for a ' +
  'rear-right buckle while the driver\'s on still holds the driver\'s seat for a rear-left buckle, and the reverse', () => {
  [{ driver: true, passenger: false }, { driver: false, passenger: true }].forEach((c) => {
    const name = JSON.stringify(c);
    const h = passengerHarness({ driver: true, carState: { beltRL: 1, beltRR: 1 },
      settings: { rearBlock: c.driver, passenger: { rearBlock: c.passenger } } });
    h.run(1000);
    switchOffAt(h, 1500);
    h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
    h.run(12000);
    const moved = (seat) => h.car.jobs.some((j) => j.seat === seat && j.dir !== 0);
    assert.strictEqual(moved('driver'), !c.driver, name + ': driver seat ' + h.logs.join('\n'));
    assert.strictEqual(moved('passenger'), !c.passenger, name + ': passenger seat ' + h.logs.join('\n'));
    assert.strictEqual(h.status, c.driver ? 'blocked: rear passenger' : 'out', name + ': driver status');
    assert.strictEqual(h.pstatus.split(':')[0], c.passenger ? 'blocked' : 'out', name + ': passenger status');
  });
});

test('each seat is judged on its own switch: both seats moved while Out, only one by its own switch signal; that ' +
  'one is ready and stays where it was put, the other (no press heard) returns', () => {
  [{ driver: true, passenger: false }, { driver: false, passenger: true }].forEach((c) => {
    const name = 'returns ' + JSON.stringify(c);
    const h = passengerHarness({ driver: true, carState: { beltDR: 1 } });
    h.run(1000);
    switchOffAt(h, 1500);
    h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
    h.at(3000, () => h.car.set({ beltDR: 0 }, h.t));
    h.run(12000);
    assert.strictEqual(h.status.split(':')[0], 'out', name + ': driver out');
    assert.strictEqual(h.pstatus.split(':')[0], 'out', name + ': passenger out');
    ['driver', 'passenger'].forEach((seat) => {
      if (c[seat]) h.at(13000, () => h.car.seatSwitch('SLV', 1, h.t, 2000, seat));
      else adjust(h, 13000, 2000, { seat: seat });
    });
    h.run(20000);
    const put = { driver: h.seat('driver').SLV, passenger: h.seat('passenger').SLV };
    h.at(21000, () => h.car.set({ beltDR: 1, beltPS: 1 }, h.t));
    h.run(40000);
    ['driver', 'passenger'].forEach((seat) => {
      if (c[seat]) {
        assert.ok(Math.abs(h.seat(seat).SLV - 33000) <= TOLERANCE, name + ': ' + seat + ' returned to 33000: ' + h.seat(seat).SLV);
      } else {
        assert.strictEqual(h.seat(seat).SLV, put[seat], name + ': ' + seat + ' stays where it was put');
        assert.ok(h.car.jobs.filter((j) => j.seat === seat && j.t >= 21000).every((j) => j.dir === 0), name + ': no ' + seat + ' motor job');
      }
    });
  });
});

test('passenger: still out at a later unbuckling keeps the first sitting position and does nothing', () => {
  const h = passengerHarness();
  h.run(1000);
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(9000);
  assert.strictEqual(h.pstatus.split(':')[0], 'out');
  const out = h.seat('passenger').SLV;
  const jobs = h.car.jobs.length;
  // buckle with the door open (no return), then unbuckle again while still out
  h.at(10000, () => h.car.set({ doorPS: 1 }, h.t));
  h.at(10500, () => h.car.set({ beltPS: 1 }, h.t));
  h.at(11000, () => h.car.set({ beltPS: 0 }, h.t));
  h.at(12000, () => h.car.set({ doorPS: 0 }, h.t));
  h.run(18000);
  assert.strictEqual(h.car.jobs.length, jobs, 'nothing moves');
  assert.strictEqual(h.pstatus.split(':')[0], 'out');
  assert.strictEqual(h.seat('passenger').SLV, out, 'still out');
  assert.strictEqual(h.state.passenger.sitting.SLV, 33000, 'the first sitting position is kept');
});

test('passenger: buckling during the exit stops it and returns once it ends with the door shut; unbuckling during the return re-exits from the first sitting position', () => {
  const h = passengerHarness({ sim: { coastCounts: 6 } });
  h.run(1000);
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(2600);
  assert.strictEqual(h.state.passenger.phase, 'exiting');
  h.at(2700, () => h.car.set({ beltPS: 1 }, h.t));
  h.run(15000);
  assert.ok(h.logs.some((l) => /passenger: buckled during the exit: stop/.test(l)), h.logs.join('\n'));
  assert.strictEqual(h.pstatus.split(':')[0], 'ready', h.logs.join('\n'));
  assert.ok(Math.abs(h.seat('passenger').SLV - 33000) <= TOLERANCE, 'back to 33000: ' + h.seat('passenger').SLV);

  // unbuckle during the return: return stops and exits again; Automatic is relative to the first sitting position
  h.at(16000, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(24000);
  assert.strictEqual(h.pstatus.split(':')[0], 'out');
  const out1 = h.seat('passenger').SLV;
  h.at(25000, () => h.car.set({ beltPS: 1 }, h.t));
  h.run(26600);
  assert.strictEqual(h.state.passenger.phase, 'returning');
  h.at(26700, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(40000);
  assert.ok(h.logs.some((l) => /passenger: unbuckled during the return: stop and exit again/.test(l)), h.logs.join('\n'));
  assert.ok(Math.abs(h.seat('passenger').SLV - 32800) <= TOLERANCE, 'exited again to sitting - 200 = 32800: ' +
    h.seat('passenger').SLV + ' (out was ' + out1 + ')');
  assert.strictEqual(h.state.passenger.sitting.SLV, 33000, 'the first sitting position is kept');
  assert.strictEqual(h.pstatus.split(':')[0], 'out');
});

test('passenger: a new buckle while the exit is already stopping for another reason, or is just finishing, still returns the seat; with the door open it stays Out', () => {
  const home = (h, what) => {
    assert.strictEqual(h.state.passenger.phase, 'idle', what + ': ' + h.logs.join('\n'));
    assert.ok(Math.abs(h.seat('passenger').SLV - 33000) <= TOLERANCE, what + ': ' + h.seat('passenger').SLV);
  };
  const run = (carState, stop, buckleAt, extra) => {
    const h = passengerHarness({ carState: carState });
    h.run(1000);
    h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
    if (stop) h.at(3000, () => h.car.set(stop, h.t));
    h.at(buckleAt, () => h.car.set(Object.assign({ beltPS: 1 }, extra), h.t));
    h.run(40000);
    return h;
  };
  for (let dt = 100; dt <= 2000; dt += 100) {
    home(run({ cond: RESIDING }, { cond: DRIVING }, 3000 + dt), 'switched on, buckled ' + dt + ' ms later');
    home(run({}, { beltRR: 1 }, 3000 + dt), 'rear-right belt, buckled ' + dt + ' ms later');
  }
  // any moment of an undisturbed exit, its last requests included
  for (let t = 1600; t <= 9000; t += 50) home(run({}, null, t), 'buckled at ' + t);
  const d = run({ cond: RESIDING }, { cond: DRIVING }, 3300, { doorPS: 1 });
  assert.strictEqual(d.state.passenger.phase, 'out', 'door open: stays Out');
  assert.strictEqual(d.state.passenger.sitting.SLV, 33000);
});

test('passenger: a rearward return waits while driving (no rear-right belt and standing), then finishes at the next standstill', () => {
  const h = passengerHarness();
  h.run(1000);
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(9000);
  h.car.driveTo('SLV', 33100, h.t, 'passenger');      // passenger moved forward while out
  h.run(25000);
  h.car.set({ gear: D, speedKmh: 8 }, h.t);
  h.at(26000, () => h.car.set({ beltPS: 1 }, h.t));
  h.run(35000);
  assert.strictEqual(h.pstatus.split(':')[0], 'out', h.logs.join('\n'));
  assert.strictEqual(h.status.split(':')[0], 'off', 'driver off');
  const before = h.car.jobs.filter((j) => j.seat === 'passenger' && j.axis === 'SLV' && j.dir === 2 && j.t > 26000);
  assert.deepStrictEqual(before, [], 'no rearward passenger job while driving');
  h.at(40000, () => h.car.set({ gear: P, speedKmh: 0 }, h.t));
  h.run(70000);
  assert.ok(Math.abs(h.seat('passenger').SLV - 33000) <= TOLERANCE, 'returned at the standstill: ' + h.seat('passenger').SLV);
  assert.strictEqual(h.pstatus.split(':')[0], 'ready');
});

test('passenger: a retry while the car is on exits again (the car being on is fine); a driver exit still refuses while on', () => {
  const h = passengerHarness({ sim: { silentGateway: false } });
  h.run(1000);
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(2500);
  h.at(2500, () => { h.car.o.silentGateway = true; });
  h.at(9000, () => { h.car.o.silentGateway = false; });
  h.run(30000);
  assert.strictEqual(h.pstatus.split(':')[0], 'out', h.logs.join('\n'));
  assert.ok(Math.abs(h.seat('passenger').SLV - 32800) <= TOLERANCE, 'passenger exited after retry: ' + h.seat('passenger').SLV);
  const tries = h.sent.filter((x) => /^call /.test(x.line) &&
    x.line.indexOf(Proto.udsRequest(Proto.PASSENGER_SEAT, Proto.SESSION_EXTENDED)) >= 0);
  assert.ok(tries.length >= 2, 'passenger session tried again: ' + tries.length);
});

test('both seats: exit at the same time; one seat stopping does not end the other; the gateway never drops a request', () => {
  const h = passengerHarness({ driver: true });
  h.run(1000);
  switchOffAt(h, 1500);
  h.at(1600, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(3000);
  assert.strictEqual(h.state.phase, 'exiting', 'driver exiting');
  assert.strictEqual(h.state.passenger.phase, 'exiting', 'passenger exiting');
  assert.strictEqual(h.state.motion.seat, 'driver');
  assert.strictEqual(h.state.passenger.motion.seat, 'passenger');
  assert.deepStrictEqual(h.car.dropped, [], 'no gateway request dropped');
  // the driver's seat switch stops only the driver's exit
  seatPress(h, 'seatFA', 3200, 200);
  h.run(20000);
  assert.strictEqual(h.status.split(':')[0], 'out', 'driver stopped: ' + h.logs.join('\n'));
  assert.strictEqual(h.pstatus.split(':')[0], 'out', 'passenger went on');
  assert.ok(Math.abs(h.seat('passenger').SLV - 32800) <= TOLERANCE, 'passenger out: ' + h.seat('passenger').SLV);
  assert.ok(h.logs.some((l) => /the seat switch: stop/.test(l)), 'driver stopped by its seat switch');
  assert.ok(!h.logs.some((l) => /passenger:.*seat switch/.test(l)), 'the seat switch never touches the passenger');
  assert.deepStrictEqual(h.car.dropped, [], 'still no gateway request dropped');
  assertMotorsStopped(h);
  // the passenger's seat switch stops only the passenger's exit
  const p = passengerHarness({ driver: true });
  p.run(1000);
  switchOffAt(p, 1500);
  p.at(1600, () => p.car.set({ beltPS: 0 }, p.t));
  p.run(3000);
  assert.strictEqual(p.state.phase, 'exiting', 'driver exiting');
  assert.strictEqual(p.state.passenger.phase, 'exiting', 'passenger exiting');
  seatSignal(p, 'passenger', [[2, 2]], 3200, 200);
  p.run(20000);
  assert.strictEqual(p.status.split(':')[0], 'out', 'driver went on: ' + p.logs.join('\n'));
  assert.strictEqual(p.pstatus.split(':')[0], 'out', 'passenger stopped: ' + p.logs.join('\n'));
  assert.ok(!p.logs.some((l) => /^\d+ the seat switch: stop/.test(l)), 'the driver was not stopped by the passenger switch');
  assert.ok(p.logs.some((l) => /^\d+ passenger: the seat switch: stop/.test(l)), 'passenger stopped by its seat switch');
  assert.ok(Math.abs(p.seat('driver').SLV - 32800) <= TOLERANCE, 'driver completed its exit: ' + p.seat('driver').SLV);
  assert.ok(p.seat('passenger').SLV > 32800 + 10, 'passenger stopped short: ' + p.seat('passenger').SLV);
  assert.ok(jobsSent(p).some((j) => j.t > 3200), 'driver motor jobs went on after the passenger press');
  assert.deepStrictEqual(p.car.dropped, [], 'still no gateway request dropped');
  assertMotorsStopped(p);
});

test('both seats: a failing passenger seat faults on its own; the driver seat still works; a switch-on clears the fault', () => {
  const h = passengerHarness({ driver: true });
  h.run(1000);
  h.at(1200, () => { h.car.o.silentGateway = true; });
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(25000);
  assert.strictEqual(h.pstatus.split(':')[0], 'fault', 'passenger fault: ' + h.logs.join('\n'));
  assert.strictEqual(h.status.split(':')[0], 'ready', 'driver not at fault');
  h.at(26000, () => { h.car.o.silentGateway = false; });
  h.run(28000);
  switchOffAt(h, 30000);
  h.run(40000);
  assert.strictEqual(h.status.split(':')[0], 'out', 'driver still exits: ' + h.logs.join('\n'));
  assert.ok(Math.abs(h.seat('driver').SLV - 32800) <= TOLERANCE, 'driver out: ' + h.seat('driver').SLV);
  assert.strictEqual(h.state.passenger.phase, 'fault');
  h.at(41000, () => h.car.set({ cond: READY }, h.t));
  h.run(43000);
  assert.strictEqual(h.state.passenger.phase, 'idle', 'a switch-on clears the passenger fault (no sitting kept)');
});

test('passenger A: buckled stops the exit, then unbuckled again before the stopped move ends: it exits again, never returns', () => {
  const h = passengerHarness({ passenger: { moveBack: 'max' } });
  h.run(1000);
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(2700);
  assert.strictEqual(h.state.passenger.phase, 'exiting');
  h.at(2700, () => h.car.set({ beltPS: 1 }, h.t));
  h.at(2800, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(30000);
  assert.ok(!/passenger: buckled during the exit: return/.test(h.logs.join('\n')), 'no return under an unbuckled passenger: ' +
    h.logs.join('\n'));
  assert.ok(/passenger: unbuckled again during the exit: exit again once standing/.test(h.logs.join('\n')), h.logs.join('\n'));
  assert.strictEqual(h.state.passenger.sitting.SLV, 33000, 'the first sitting position is kept');
  assert.strictEqual(h.pstatus.split(':')[0], 'out', h.logs.join('\n'));
  assert.ok(Math.abs(h.seat('passenger').SLV - 32750) <= TOLERANCE, 'exited again: ' + h.seat('passenger').SLV);
  assertMotorsStopped(h);
});

test('passenger B: unbuckled stops the return, then buckled again before it ends: no exit; with the door shut the return goes on', () => {
  const h = passengerHarness({ passenger: { moveBack: 'max' } });
  h.run(1000);
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(9000);
  assert.strictEqual(h.pstatus.split(':')[0], 'out');
  h.at(12000, () => h.car.set({ beltPS: 1 }, h.t));
  h.run(13500);
  assert.strictEqual(h.state.passenger.phase, 'returning');
  h.at(13700, () => h.car.set({ beltPS: 0 }, h.t));
  h.at(13800, () => h.car.set({ beltPS: 1 }, h.t));
  h.run(40000);
  assert.ok(!/passenger: unbuckled while standing and occupied: exit/.test(h.logs.filter((l) => /^1[5-9]\d\d\d |^[2-9]\d{4} /.test(l)).join('\n')),
    'no exit after the new buckle: ' + h.logs.join('\n'));
  assert.ok(/passenger: buckled again during the return: return/.test(h.logs.join('\n')), h.logs.join('\n'));
  assert.strictEqual(h.pstatus.split(':')[0], 'ready', 'return finished to the sitting position: ' + h.logs.join('\n'));
  assert.ok(Math.abs(h.seat('passenger').SLV - 33000) <= TOLERANCE, 'back at 33000: ' + h.seat('passenger').SLV);
  assert.strictEqual(h.state.car.beltPS, 1);
  assertMotorsStopped(h);
});

test('passenger C: a waiting exit is dropped by the belt heard buckled even without an edge; unknown keeps it waiting', () => {
  const h = passengerHarness({ carState: { cond: DRIVING, gear: D, speedKmh: 0 } });
  h.run(1000);
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(2500);
  assert.strictEqual(h.state.passenger.pendingExit, true);
  h.at(2500, () => h.car.set({ beltPS: 3 }, h.t));
  h.run(3000);
  assert.strictEqual(h.state.passenger.pendingExit, true, 'unknown keeps waiting');
  h.at(3000, () => h.car.set({ beltPS: 1 }, h.t));
  h.run(3500);
  assert.strictEqual(h.state.passenger.pendingExit, false, 'belt heard 1 drops it');
  h.at(6000, () => h.car.set({ gear: P }, h.t));
  h.run(30000);
  assert.deepStrictEqual(h.car.jobs, [], 'no exit with the passenger buckled');
  assert.strictEqual(h.state.passenger.phase, 'idle');
  assert.strictEqual(h.pstatus.split(':')[0], 'ready');
});

test('passenger D: unbuckling during the waiting rearward rest cancels it and exits once standing, first sitting kept', () => {
  const h = passengerHarness({ passenger: { moveBack: 'max' } });
  h.run(1000);
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(9000);
  assert.strictEqual(h.pstatus.split(':')[0], 'out');
  h.car.driveTo('SLV', 33100, h.t, 'passenger');
  h.run(25000);
  h.car.set({ gear: D, speedKmh: 8 }, h.t);
  h.at(26000, () => h.car.set({ beltPS: 1 }, h.t));
  h.run(35000);
  assert.strictEqual(h.state.passenger.resume, true, 'the rearward rest waits: ' + h.logs.join('\n'));
  h.at(36000, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(39000);
  assert.strictEqual(h.state.passenger.resume, false, 'the waiting rest was cancelled');
  assert.strictEqual(h.state.passenger.pendingExit, true, 'the exit waits for standing');
  assert.strictEqual(h.car.jobs.filter((j) => j.seat === 'passenger' && j.t > 36000).length, 0, 'no move while driving');
  h.at(40000, () => h.car.set({ gear: P, speedKmh: 0 }, h.t));
  h.run(60000);
  assert.ok(/passenger: unbuckled during the return: the waiting rest is cancelled/.test(h.logs.join('\n')), h.logs.join('\n'));
  assert.strictEqual(h.state.passenger.sitting.SLV, 33000, 'the first sitting position is kept');
  assert.strictEqual(h.pstatus.split(':')[0], 'out', h.logs.join('\n'));
  assert.ok(Math.abs(h.seat('passenger').SLV - 32750) <= TOLERANCE, 'exited once standing: ' + h.seat('passenger').SLV);
  assertMotorsStopped(h);

  // a passenger switch press cancels the waiting rest of the return (while driving, and held as the car stands)
  ['driving', 'standstill'].forEach((when) => {
    const r = passengerHarness({ passenger: { moveBack: 'max' } });
    r.run(1000);
    r.at(1500, () => r.car.set({ beltPS: 0 }, r.t));
    r.run(9000);
    assert.strictEqual(r.pstatus.split(':')[0], 'out', when + ': out before the return');
    r.car.driveTo('SLV', 33100, r.t, 'passenger');
    r.run(25000);
    r.car.set({ gear: D, speedKmh: 8 }, r.t);
    r.at(26000, () => r.car.set({ beltPS: 1 }, r.t));
    r.run(35000);
    assert.strictEqual(r.state.passenger.resume, true, when + ': the rearward rest waits: ' + r.logs.join('\n'));
    seatSignal(r, 'passenger', [[1, when === 'driving' ? 1 : 2]], 36000, 2000);
    if (when === 'standstill') r.at(36200, () => r.car.set({ gear: P, speedKmh: 0 }, r.t));
    r.run(45000);
    assert.strictEqual(r.state.passenger.resume, false, when + ': the waiting rest was cancelled');
    assert.ok(r.logs.some((l) => /passenger: the seat switch: the rest of the return waits for the next return event/.test(l)),
      when + ': ' + r.logs.join('\n'));
    assert.strictEqual(r.car.jobs.filter((j) => j.seat === 'passenger' && j.t > 36000).length, 0, when + ': no rest job');
    if (when === 'standstill') r.at(46000, () => r.car.set({ gear: P, speedKmh: 0 }, r.t));
    r.run(50000);
    assert.strictEqual(r.car.jobs.filter((j) => j.seat === 'passenger' && j.t > 36000).length, 0,
      when + ': nothing runs at the standstill');
    assert.strictEqual(r.pstatus.split(':')[0], 'out', when + ': ' + r.logs.join('\n'));
    assert.strictEqual(r.state.passenger.sitting.SLV, 33000, when + ': sitting kept');
    assertMotorsStopped(r);
  });
});

test('passenger E: Automatic relative to the sitting position never drives forward (noForward)', () => {
  const saved = { automatic: true, passenger: { sitting: { SLV: 33000 }, out: { SLV: 32750 } } };
  const h = new Harness({
    core: { saved: saved },
    settings: { enabled: false, rearBlock: true,
      passenger: { enabled: true, exitMode: 'automatic', moveBack: 'max', saveAllAxes: false, exitPosition: null } },
    car: { car: { cond: DRIVING, gear: D, speedKmh: 0, beltDR: 0, beltPS: 1, beltRL: 0, beltRR: 0, occPS: 3, doorDR: 0, doorPS: 0 },
      passengerSeat: { SLV: 32750, SHV: 32700, LNV: 32500, SNV: 32700 } } });
  h.run(1000);
  assert.strictEqual(h.state.passenger.phase, 'out');
  h.at(1500, () => h.car.set({ beltPS: 0 }, h.t));
  h.at(2000, () => h.car.set({ beltPS: 1 }, h.t));
  h.run(2600);
  assert.strictEqual(h.state.passenger.phase, 'returning');
  h.at(3000, () => h.car.set({ beltPS: 0 }, h.t));
  h.run(8000);
  assert.strictEqual(h.state.passenger.phase, 'out', h.logs.join('\n'));
  assert.strictEqual(h.state.passenger.pendingExit, true, 'the exit waits for standing');
  h.car.driveTo('SLV', 32700, h.t, 'passenger');
  h.run(14000);
  h.at(15000, () => h.car.set({ gear: P }, h.t));
  h.run(30000);
  const forward = h.car.jobs.filter((j) => j.seat === 'passenger' && j.axis === 'SLV' && j.dir === Proto.PLUS && j.t > 15000);
  assert.deepStrictEqual(forward, [], 'no forward passenger drive: ' + h.logs.join('\n'));
  assert.strictEqual(h.car.jobs.filter((j) => j.seat === 'passenger' && j.t > 15000).length, 0, 'no motor job: ' +
    h.logs.join('\n'));
  assert.ok(h.logs.some((l) => /32750 is forward of 32700: left where it is/.test(l)), h.logs.join('\n'));
  assert.strictEqual(h.pstatus.split(':')[0], 'out', h.logs.join('\n'));
  assert.strictEqual(h.state.passenger.sitting.SLV, 33000, 'sitting kept');
  assert.ok(Math.abs(h.seat('passenger').SLV - 32700) <= TOLERANCE, 'left at 32700: ' + h.seat('passenger').SLV);
  assertMotorsStopped(h);
});

test('passenger: belt changes by level (through unknown, no edge) stop a running exit on 1 and a running return on 0', () => {
  const e = passengerHarness({ passenger: { moveBack: 'max' } });
  e.run(1000);
  e.at(1500, () => e.car.set({ beltPS: 0 }, e.t));
  e.run(2600);
  assert.strictEqual(e.state.passenger.phase, 'exiting');
  e.at(2700, () => e.car.set({ beltPS: 3 }, e.t));
  e.at(3000, () => e.car.set({ beltPS: 1 }, e.t));
  e.run(14000);
  assert.ok(/passenger: buckled during the exit: stop/.test(e.logs.join('\n')), e.logs.join('\n'));
  assert.ok(e.seat('passenger').SLV > 32750 + 50, 'never driven to the exit target after the belt was heard 1: ' +
    e.seat('passenger').SLV);

  const r = passengerHarness({ passenger: { moveBack: 'max' } });
  r.run(1000);
  r.at(1500, () => r.car.set({ beltPS: 0 }, r.t));
  r.run(9000);
  assert.strictEqual(r.pstatus.split(':')[0], 'out');
  r.at(10000, () => r.car.set({ beltPS: 1 }, r.t));
  r.run(11500);
  assert.strictEqual(r.state.passenger.phase, 'returning');
  r.at(11600, () => r.car.set({ beltPS: 3 }, r.t));
  r.at(11900, () => r.car.set({ beltPS: 0 }, r.t));
  r.run(30000);
  assert.ok(/passenger: unbuckled during the return: stop and exit again/.test(r.logs.join('\n')), r.logs.join('\n'));
  assert.strictEqual(r.state.passenger.phase, 'out', 'exited again after the level unbuckling: ' + r.logs.join('\n'));
  assert.ok(Math.abs(r.seat('passenger').SLV - 32750) <= TOLERANCE, 'exited again: ' + r.seat('passenger').SLV);
  assertMotorsStopped(r);
});

test('passenger: retries do not start against the belt value (exit needs 0, return needs 1)', () => {
  const e = passengerHarness();
  e.run(1000);
  e.at(1500, () => e.car.set({ beltPS: 0 }, e.t));
  e.run(2500);
  assert.strictEqual(e.state.passenger.phase, 'exiting');
  e.at(2500, () => { e.car.o.silentGateway = true; });
  e.at(3000, () => e.car.set({ beltPS: 3 }, e.t));
  e.at(9000, () => { e.car.o.silentGateway = false; });
  e.run(30000);
  assert.strictEqual(e.state.passenger.phase, 'out', e.logs.join('\n'));
  assert.ok(!/passenger: the exit failed \(1 in a row\): again/.test(e.logs.join('\n')), 'no retry against unknown: ' + e.logs.join('\n'));
  const tries = e.sent.filter((x) => /^call /.test(x.line) &&
    x.line.indexOf(Proto.udsRequest(Proto.PASSENGER_SEAT, Proto.SESSION_EXTENDED)) >= 0);
  assert.strictEqual(tries.length, 1, 'one attempt only: ' + tries.length);

  const saved = { automatic: true, passenger: { sitting: { SLV: 33000 }, out: { SLV: 32800 } } };
  const r = new Harness({ core: { saved: saved },
    settings: { enabled: false, rearBlock: true,
      passenger: { enabled: true, exitMode: 'automatic', moveBack: 'medium', saveAllAxes: false, exitPosition: null } },
    car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 0, beltPS: 0, beltRL: 0, beltRR: 0, occPS: 3, doorDR: 0, doorPS: 0 },
      passengerSeat: { SLV: 32800, SHV: 32700, LNV: 32500, SNV: 32700 } } });
  r.run(1000);
  assert.strictEqual(r.state.passenger.phase, 'out');
  r.at(1200, () => r.car.set({ beltPS: 1 }, r.t));
  r.run(1800);
  assert.strictEqual(r.state.passenger.phase, 'returning');
  r.at(1800, () => { r.car.o.silentGateway = true; });
  r.at(2200, () => r.car.set({ beltPS: 3 }, r.t));
  r.at(8000, () => { r.car.o.silentGateway = false; });
  r.run(30000);
  assert.ok(/passenger: the return failed.*may not start again now/.test(r.logs.join('\n')), r.logs.join('\n'));
  assert.ok(!/passenger: the return failed \(1 in a row\): again/.test(r.logs.join('\n')), 'no retry against unknown: ' + r.logs.join('\n'));
});

test('STOP timing: a purposeful stop reaches one module within one extra request with both seats moving, and a second stop within one STOP after it', () => {
  // Sweep the switch-on across the move loop with the simulated car's 200 ms gateway (module acts halfway):
  // measured worst signal -> module STOP act: one seat 298 ms; both seats, first STOP 298 ms and second 498 ms (one
  // STOP request, 200 ms, after the first). Bounds below hold the measured values with slack.
  function sweep(both) {
    let worst = { first: 0, second: 0 };
    for (let off = 0; off <= 2600; off += 53) {
      const h = passengerHarness({ driver: true, carState: { cond: DRIVING } });
      if (!both) {
        h.settings(Object.assign({}, h.section, { passenger: Object.assign({}, h.section.passenger, { enabled: false }) }));
      }
      h.run(800);
      h.at(900, () => h.car.set({ cond: ENDING }, h.t));
      h.at(1000, () => { if (both) h.car.set({ beltPS: 0 }, h.t); });
      h.run(1600);
      const signalAt = 1600 + off;
      const before = h.car.jobs.length;
      h.at(signalAt, () => h.car.set({ cond: READY }, h.t));
      h.run(signalAt + 5000);
      const stops = h.car.jobs.slice(before).filter((j) => j.dir === 0).map((j) => j.t - signalAt);
      if (stops.length) worst.first = Math.max(worst.first, stops[0]);
      if (stops.length > 1) worst.second = Math.max(worst.second, stops[1]);
    }
    return worst;
  }
  const one = sweep(false);
  const both = sweep(true);
  assert.ok(one.first > 0 && one.first <= 350, 'one seat worst STOP ' + one.first + ' ms');
  assert.ok(both.first > 0 && both.first <= one.first + 220, 'both seats first STOP ' + both.first + ' ms vs one seat ' + one.first + ' ms');
  assert.ok(both.second > 0 && both.second <= both.first + 230, 'second STOP ' + both.second + ' ms after first ' + both.first + ' ms');
});

test('passenger: saved positions restore per seat, old files still load, and a write waits for either seat\'s move', () => {
  const saved = { automatic: true, sitting: { SLV: 33000 }, out: { SLV: 32800 },
    passenger: { sitting: { SLV: 33000 }, out: { SLV: 32800 } } };
  const h = new Harness({ core: { saved: saved }, settings: { enabled: true, passenger: { enabled: true } },
    car: { seat: { SLV: 32800 }, car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, beltPS: 1, occPS: 3, doorDR: 0, doorPS: 0 } } });
  h.run(2000);
  assert.strictEqual(h.status, 'out: buckle again');
  assert.strictEqual(h.pstatus, 'out: buckle again');
  assert.deepStrictEqual(h.car.jobs, [], 'nothing moved on restore');
  const old = new Harness({ core: { saved: { automatic: true, sitting: { SLV: 33000 }, out: { SLV: 32800 } } },
    settings: { enabled: true, passenger: { enabled: false } },
    car: { seat: { SLV: 32800 }, car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, beltPS: 1, occPS: 3 } } });
  old.run(1000);
  assert.strictEqual(old.state.passenger.sitting, null, 'no passenger part in an old file');
  assert.strictEqual(old.status, 'out: buckle again');
  [{ sitting: { SLV: 1 } }, { sitting: { SLV: 33000 }, out: 'bad' }, 'broken', []].forEach((bad) => {
    const h2 = new Harness({ core: { saved: { automatic: true, passenger: bad } },
      settings: { enabled: true, passenger: { enabled: true } },
      car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltPS: 1, occPS: 3 } } });
    h2.run(1000);
    assert.strictEqual(h2.state.passenger.sitting, null, 'invalid passenger part ignored: ' + JSON.stringify(bad));
    assert.strictEqual(h2.state.passenger.phase, 'idle', 'nothing restored from an invalid part');
  });
});

test('shared gateway link: one request over both seats, an answer only for the seat it names, a STOP for either before queued reads', () => {
  const linkLib = require('../../lib/easy-exit/link');
  const shadow = require('../../lib/easy-exit/shadow');
  const out = { helper: [] };
  const link = linkLib.init();
  link.up = true;
  const ctx = { now: 1000, out: out, shared: true };
  const pos = [0x62, 0xd7, 0x02];
  Proto.AXES.forEach((a) => pos.push(33000 >> 8, 33000 & 255));
  const answer = (unit) => ({ type: 'ev', key: Proto.EV.gateway, hex: shadow.gatewayEventHex(pos, unit) });
  linkLib.uds(link, ctx, Proto.READ_POSITIONS, 'driver', false, Proto.DRIVER_SEAT);
  linkLib.uds(link, ctx, Proto.READ_POSITIONS, 'passenger', false, Proto.PASSENGER_SEAT);
  assert.strictEqual(out.helper.length, 1, 'one request at a time, for the driver');
  assert.ok(out.helper[0].indexOf(Proto.udsRequest(Proto.DRIVER_SEAT, Proto.READ_POSITIONS)) >= 0);
  const id = +out.helper[0].split(' ')[1];
  linkLib.onLine(link, ctx, { type: 'ok', id: id, hex: '00000001' });
  // a passenger answer arriving while the driver request is active is ignored
  assert.deepStrictEqual(linkLib.onLine(link, ctx, answer(Proto.PASSENGER_SEAT)) || [], []);
  assert.ok(link.active && link.active.tag === 'driver', 'the driver request still waits for its own answer');
  // a passenger STOP queued now goes ahead of the passenger read once the driver answer comes
  linkLib.uds(link, ctx, Proto.motorStop('SLV'), 'passenger-stop', true, Proto.PASSENGER_SEAT);
  const res = linkLib.onLine(link, ctx, answer(Proto.DRIVER_SEAT));
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].tag, 'driver');
  assert.strictEqual(out.helper.length, 1, 'the next request waits for pump after the core handles the answer');
  linkLib.pump(link, ctx);
  assert.strictEqual(out.helper.length, 2);
  assert.ok(/ urgent$/.test(out.helper[1]) && out.helper[1].indexOf(Proto.udsRequest(Proto.PASSENGER_SEAT, Proto.motorStop('SLV'))) >= 0,
    'the passenger STOP goes before the queued passenger read: ' + out.helper[1]);
});

// --- the out position check: Out is kept after easy exit was off only if the seat is still where the exit left it --

// The three ways the driver's easy exit goes off and on again. Like the shell, the helper stops while easy exit is
// off (nothing else is on) and starts again after it comes back on.
const OFF_WAYS = {
  'Driver seat unticked': { off: (h) => h.settings(Object.assign({}, h.section, { enabled: false })),
    on: (h) => h.settings(Object.assign({}, h.section, { enabled: true })) },
  'the master switch': { off: (h) => h.master(false), on: (h) => h.master(true) },
  'Comfort\'s easy exit': { off: (h) => h.comfort(true), on: (h) => h.comfort(false) },
};

// Out (the seat 200 back, the driver back in, unbuckled, the door shut); easy exit goes off at 21 s, `whileOff` runs
// at 22 s, it comes back on at 26 s (the helper up 100 ms later) and the driver buckles at 30 s.
function offAndOn(way, whileOff, opts) {
  const h = outReady(opts);
  h.at(21000, () => { OFF_WAYS[way].off(h); h.input({ kind: 'helper', up: false }); });
  if (whileOff) h.at(22000, () => whileOff(h));
  h.at(26000, () => OFF_WAYS[way].on(h));
  h.at(26100, () => h.input({ kind: 'helper', up: true }));
  h.at(30000, () => h.car.set({ beltDR: 1 }, h.t));
  return h;
}

function positionReads(h, from) {
  const read = Proto.udsRequest(Proto.DRIVER_SEAT, Proto.READ_POSITIONS).toLowerCase();
  return h.sent.filter((s) => s.t >= from && s.line.toLowerCase().indexOf(read) >= 0);
}

Object.keys(OFF_WAYS).forEach((way) => {
  test('out position check, ' + way + ': the seat moved while easy exit was off (a profile recall), on again: ' +
    'the sitting position is forgotten, ready, the buckle moves nothing', () => {
    const h = offAndOn(way, (x) => x.car.driveTo('SLV', 32500, x.t));
    h.run(29000);
    assert.strictEqual(positionReads(h, 26000).length, 1, 'one position read: ' + h.logs.join('\n'));
    assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
    assert.strictEqual(h.state.sitting, null);
    assert.deepStrictEqual(h.persists[h.persists.length - 1].value, { automatic: true }, 'dropped from the saved state');
    assert.ok(h.logs.some((l) => /not at its out position/.test(l)), h.logs.join('\n'));
    h.run(45000);
    assert.ok(h.car.jobs.every((j) => j.t < 21000), 'nothing moves after easy exit is back on');
    assert.ok(Math.abs(h.seat().SLV - 32500) <= 1, 'the seat stays where it is: ' + h.seat().SLV);
  });

  test('out position check, ' + way + ': the seat still at the out position: Out kept, the buckle returns it', () => {
    const h = offAndOn(way);
    h.run(29000);
    assert.strictEqual(positionReads(h, 26000).length, 1, 'one position read');
    assert.strictEqual(h.status, 'out', h.logs.join('\n'));
    assert.ok(h.logs.some((l) => /still at its out position: Out kept/.test(l)), h.logs.join('\n'));
    h.run(45000);
    assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned: ' + h.seat().SLV);
    assert.strictEqual(h.status, 'ready');
  });

  test('out position check, ' + way + ': the seat module does not answer the read: forgotten, nothing moves', () => {
    const h = offAndOn(way, (x) => { x.car.o.silentGateway = true; });
    h.at(29500, () => { h.car.o.silentGateway = false; });   // after the read's 3 s deadline (resends included)
    h.run(45000);
    assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
    assert.strictEqual(h.state.sitting, null);
    assert.ok(h.logs.some((l) => /out position check failed/.test(l)), h.logs.join('\n'));
    assert.ok(h.car.jobs.every((j) => j.t < 21000), 'nothing moves');
  });
});

test('out position check: within the tolerance (10 counts on each axis the exit moved) Out is kept; 11 off is moved', () => {
  [[8, 'out'], [-10, 'out'], [11, 'ready'], [-12, 'ready']].forEach((c) => {
    const h = offAndOn('Driver seat unticked', (x) => {
      const at = x.seat().SLV;
      x.car.driveTo('SLV', at + c[0], x.t);
    });
    h.run(29000);
    assert.strictEqual(h.status, c[1], c[0] + ' counts: ' + h.logs.join('\n'));
  });
});

test('out position check, Fixed with every axis: a height change alone while off is a move', () => {
  const settings = { enabled: true, exitMode: 'fixed', exitPosition: { SLV: 32800, SHV: 32400 } };
  const h = offAndOn('Driver seat unticked', (x) => x.car.driveTo('SHV', 32600, x.t), { settings: settings });
  h.run(29000);
  assert.strictEqual(h.status, 'ready', h.logs.join('\n'));
  assert.strictEqual(h.state.sitting, null);
});

test('out position check: no check while easy exit stays on, and none after it comes back on Idle', () => {
  const h = outReady();
  h.run(29000);
  assert.deepStrictEqual(positionReads(h, 9000), [], 'Out reached by the exit: no check');
  const i = standingInPBuckled();
  i.at(3000, () => i.settings({ enabled: false }));
  i.at(5000, () => i.settings({ enabled: true }));
  i.run(10000);
  assert.deepStrictEqual(positionReads(i, 0), [], 'nothing saved: no check');
  assert.strictEqual(i.status, 'ready');
});

test('out position check at a service start with a saved Out: the seat moved while the service was down: forgotten ' +
  'and the saved state cleared, no hint; still at the out position: the hint, as before', () => {
  const moved = outHintHarness({ seat: { SLV: 33000 } });
  moved.run(20000);
  assert.strictEqual(moved.status, 'ready', moved.logs.join('\n'));
  assert.deepStrictEqual(moved.persists.map((p) => p.value), [{ automatic: true }]);
  assert.strictEqual(positionReads(moved, 0).length, 1);
  moved.at(21000, () => moved.car.set({ beltDR: 0 }, moved.t));
  moved.at(22000, () => moved.car.set({ beltDR: 1 }, moved.t));
  moved.run(35000);
  assert.deepStrictEqual(moved.car.jobs, [], 'the buckle moves nothing');
  const kept = outHintHarness();
  kept.run(20000);
  assert.strictEqual(kept.status, BUCKLE_AGAIN, kept.logs.join('\n'));
  assert.deepStrictEqual(kept.statuses, ['out', 'out'], 'plain Out while the read runs, then the hint');
  assert.deepStrictEqual(kept.persists, []);
});

test('out position check at a service start: a profile change heard at the start drops Out and the check with it; ' +
  'a later exit\'s Out is not checked', () => {
  const saved = { automatic: true, sitting: { SLV: 33000 }, out: { SLV: 32900 }, profile: 0 };
  const h = new Harness({ core: { saved: saved }, car: { seat: { SLV: 32900 },
    car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0, profile: 1 } } });
  h.run(3000);
  assert.strictEqual(h.state.sitting, null, h.logs.join('\n'));
  assert.strictEqual(h.state.outCheck, null, 'no check left armed');
  switchOffAt(h, 4000);
  h.run(15000);
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  assert.ok(!h.logs.some((l) => /out position/.test(l)), 'no out position check: ' + h.logs.join('\n'));
});

test('out position check at a service start: the read fails because the helper goes away: forgotten', () => {
  const h = outHintHarness({ silentGateway: true });
  h.at(1000, () => h.input({ kind: 'helper', up: false }));
  h.run(5000);
  assert.strictEqual(h.state.sitting, null, h.logs.join('\n'));
  assert.strictEqual(h.state.phase, 'idle');
  assert.deepStrictEqual(h.persists.map((p) => p.value), [{ automatic: true }]);
});

test('out position check at a service start: the passenger\'s Out is restored as before, without a read', () => {
  const h = outPassengerHintHarness({ seat: { SLV: 32000 } });
  h.run(20000);
  assert.strictEqual(h.pstatus, BUCKLE_AGAIN, h.logs.join('\n'));
  assert.ok(h.state.passenger.sitting, 'the passenger\'s sitting position kept');
  const read = Proto.udsRequest(Proto.PASSENGER_SEAT, Proto.READ_POSITIONS).toLowerCase();
  assert.ok(!h.sent.some((s) => s.line.toLowerCase().indexOf(read) >= 0), 'no read of the passenger seat');
  assert.deepStrictEqual(positionReads(h, 0), [], 'no driver sitting position: no driver read');
});

test('out position check: a buckle or a switch-on while the read is pending waits for its answer, then returns, or ' +
  'not when the seat moved', () => {
  const events = {
    buckle: (h) => h.car.set({ beltDR: 1 }, h.t),
    'switch-on': (h) => h.car.set({ cond: READY }, h.t),
  };
  Object.keys(events).forEach((name) => {
    [false, true].forEach((moved) => {
      const what = name + (moved ? ', moved' : ', at out');
      // the module answers slowly: the event comes while the read is still unanswered
      const h = outReady({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0 }, udsMs: 200 } });
      h.at(21000, () => h.settings({ enabled: false }));
      if (moved) h.at(22000, () => h.car.driveTo('SLV', 32500, h.t));
      h.at(26000, () => { h.car.o.udsMs = 2000; h.settings({ enabled: true }); });
      h.at(26500, () => events[name](h));
      h.at(28100, () => { h.car.o.udsMs = 200; });
      h.run(27900);
      assert.ok(positionReads(h, 26000).length >= 1, what + ': the read (resent while unanswered)');
      assert.ok(h.car.jobs.every((j) => j.t < 21000), what + ': nothing moves before the answer');
      assert.ok(h.logs.some((l) => /waits for the out position check/.test(l)), what + ': ' + h.logs.join('\n'));
      h.run(60000);
      if (moved) {
        assert.ok(h.car.jobs.every((j) => j.t < 21000), what + ': nothing moves');
        assert.strictEqual(h.status, 'ready', what);
      } else {
        assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, what + ': returned: ' + h.seat().SLV);
        assert.strictEqual(h.status, 'ready', what);
      }
    });
  });
});

test('out position check: the driver unbuckling while a buckle waits for the read forgets it, also through an unknown ' +
  'belt; Out is kept', () => {
  [[0], [3, 0]].forEach((belts) => {
    const h = outReady({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0, beltDR: 1, doorDR: 0 }, udsMs: 200 } });
    h.at(21000, () => h.settings({ enabled: false }));
    h.at(26000, () => { h.car.o.udsMs = 2000; h.settings({ enabled: true }); });
    h.at(26500, () => h.car.set({ beltDR: 1 }, h.t));
    belts.forEach((v, i) => h.at(26800 + i * 200, () => h.car.set({ beltDR: v }, h.t)));
    h.at(28100, () => { h.car.o.udsMs = 200; });
    h.run(60000);
    assert.ok(h.logs.some((l) => /waits for the out position check/.test(l)), h.logs.join('\n'));
    assert.ok(h.car.jobs.every((j) => j.t < 21000), belts + ': nothing moves: ' + h.logs.join('\n'));
    assert.strictEqual(h.status, 'out', String(belts));
  });
});

test('out position check: a return stopped by unticking keeps where it stopped as the out position, so ticking ' +
  'again keeps Out and the next buckle finishes the return', () => {
  const h = outReady();
  h.at(25000, () => h.car.set({ beltDR: 1 }, h.t));
  h.at(26500, () => h.settings({ enabled: false }));
  h.at(31000, () => h.settings({ enabled: true }));
  h.run(34000);
  assert.strictEqual(h.status, 'out', h.logs.join('\n'));
  assert.ok(33000 - h.seat().SLV > 20, 'stopped part way: ' + h.seat().SLV);
  h.at(35000, () => h.car.set({ beltDR: 0 }, h.t));
  h.at(36000, () => h.car.set({ beltDR: 1 }, h.t));
  h.run(50000);
  assert.ok(Math.abs(h.seat().SLV - 33000) <= TOLERANCE, 'returned: ' + h.seat().SLV);
});

let passed = 0;
const failures = [];   // '<name> [<first line of the error>]', repeated on the last line so a run cut with tail keeps them
const only = process.argv[2];
tests.forEach((tc) => {
  if (only && tc.name.indexOf(only) < 0) return;
  try {
    tc.fn();
    console.log('ok   ' + tc.name);
    passed++;
  } catch (e) {
    console.log('FAIL ' + tc.name + '\n     ' + (e && e.stack || e).toString().split('\n').slice(0, 4).join('\n     '));
    failures.push(tc.name + ' [' + String(e && e.message || e).split('\n')[0] + ']');
  }
});
console.log((failures.length ? 'FAILED' : 'PASSED') + ': ' + passed + ' passed, ' + failures.length + ' failed' +
  (failures.length ? ': ' + failures.slice(0, 5).join('; ') + (failures.length > 5 ? '; and ' + (failures.length - 5) + ' more' : '') : '') +
  ' (core, node ' + process.version + ')');
process.exitCode = failures.length ? 1 : 0;
