#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit's core seam: the pure core (lib/easy-exit/core.js) driven with helper lines and explicit times against a
// simulated car and seat (harness.js, sim-car.js). Asserts only what a driver would notice: whether, where and when
// the seat moves, what is persisted, what the app is told. Plain node, no dependencies; Node 8.16.2 too.
//
//   node test/easy-exit/core-test.js [name-substring]
'use strict';

const assert = require('assert');
const Harness = require('./harness').Harness;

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

function standingInP(opts) {
  return new Harness(Object.assign({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0 } } }, opts));
}

// Every motor job the module carried out after the first is answered by a STOP or the module's own end.
function assertMotorsStopped(h) {
  assert.deepStrictEqual(h.car.motorsAt(h.t + 3500), [], 'no motor runs (or would run on) after the move');
  const last = h.car.jobs[h.car.jobs.length - 1];
  if (last) assert.strictEqual(last.dir, 0, 'the last thing the module was told is a STOP');
}

test('switch-off in P: the seat moves back 100 counts fore-aft, the app sees exiting then out, the state is persisted', () => {
  const h = standingInP();
  h.run(1000);
  assert.deepStrictEqual(h.statuses, ['starting', 'ready']);
  const before = h.seat();
  switchOffAt(h, 2000);
  h.run(10000);
  const after = h.seat();
  assert.ok(Math.abs(after.SLV - (before.SLV - 100)) <= TOLERANCE, 'fore-aft ' + before.SLV + ' -> ' + after.SLV);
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
  const h = new Harness({ car: { car: { cond: READY, gear: P, speedKmh: 0 } } });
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
  const h = new Harness({ car: { car: { cond: DRIVING, gear: D, speedKmh: 0 } } });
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
  h.at(8000, () => h.car.set({ cond: READY }, h.t));
  switchOffAt(h, 9000);
  h.run(16000);
  assert.strictEqual(h.car.jobs.filter((j) => j.dir === 0).length, 1, 'one move, one STOP');
  assert.strictEqual(h.persists.length, 1);
});

test('a seat that does not move (stuck): the move ends at its deadline with a STOP; nothing runs on', () => {
  const h = standingInP({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0 }, rates: { SLV: [0, 0] } } });
  switchOffAt(h, 1000);
  h.run(20000);
  const stops = h.car.jobs.filter((j) => j.dir === 0);
  assert.ok(stops.length >= 1, 'a STOP');
  assert.ok(stops[0].t < 1000 + 8000, 'by the deadline (' + stops[0].t + ')');
  assertMotorsStopped(h);
  assert.notStrictEqual(h.statuses[h.statuses.length - 1], 'exiting');
  assert.ok(h.logs.some((l) => /deadline/.test(l)), h.logs.join('\n'));
});

test('the module never answers: nothing moves, the exit gives up and easy exit is ready again', () => {
  const h = standingInP({ car: { car: { cond: DRIVING, gear: P, speedKmh: 0 }, silentGateway: true } });
  switchOffAt(h, 1000);
  h.run(15000);
  assert.deepStrictEqual(h.car.jobs, []);
  assert.deepStrictEqual(h.statuses, ['starting', 'ready', 'exiting', 'ready']);
  assert.deepStrictEqual(h.persists, []);
  assert.strictEqual(h.wakeAt, null, 'nothing left waiting');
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

test('a STOP goes out at once beside a request in flight (urgent); no motor runs on', () => {
  const h = standingInP();
  switchOffAt(h, 1000);
  h.at(1000 + 600, () => h.settings({ enabled: false }));   // a motor job is in flight around now
  h.run(10000);
  const urgent = h.sent.filter((x) => / urgent$/.test(x.line));
  assert.ok(urgent.length >= 1);
  assert.strictEqual(urgent[0].t, 1600, 'sent at once, not after the request in flight');
  assertMotorsStopped(h);
});

let passed = 0;
let failed = 0;
const only = process.argv[2];
tests.forEach((tc) => {
  if (only && tc.name.indexOf(only) < 0) return;
  try {
    tc.fn();
    console.log('ok   ' + tc.name);
    passed++;
  } catch (e) {
    console.log('FAIL ' + tc.name + '\n     ' + (e && e.stack || e).toString().split('\n').slice(0, 4).join('\n     '));
    failed++;
  }
});
console.log((failed ? 'FAILED' : 'PASSED') + ': ' + passed + ' passed, ' + failed + ' failed (core, node ' + process.version + ')');
process.exitCode = failed ? 1 : 0;
