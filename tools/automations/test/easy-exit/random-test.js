#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit's safety invariants over random event sequences (spec: "Testing", user story 53). Each run is a seeded
// random car (an automatic or a manual) and a random script of what the car and the driver do: switch on and off,
// gears, speeds, the parking brake, belts, the driver's door, remote starts, signals going silent, head-unit
// sleeps, easy exit switched off and on, the master switch and Comfort's easy exit (ticket 08). It runs against the pure core in virtual time (harness.js, sim-car.js),
// and every invariant is checked after every core step and at the end of the run. A failure prints its seed, the
// script and the core's last log lines; the same seed replays it. Also the rear-left belt and the rear passenger
// block setting (ticket 07), the belt memory that clears only at a switch-on after the car was off (ticket 14), and
// stops arriving while a failed move is still ending (review findings 1-2).
//
//   node test/easy-exit/random-test.js [runs] [first seed]       defaults: 2000 runs, seed 1
//
// Adding an invariant (later tickets): push { name, step(run, input, before, r), end(run) } onto INVARIANTS (both
// optional); throw (assert) to fail. run: { h (the Harness), seed, auto (the car is an automatic), truth() (the car as
// it is now: standing, remoteStart and its raw values), script, moves: [{ t, phase, input }] (each move's start) }.
// Plain node, no dependencies; Node 8.16.2 too.
'use strict';

const MOTION = require('../../lib/easy-exit/motion').DEFAULTS;

const assert = require('assert');
const Harness = require('./harness').Harness;
const P = require('../../lib/easy-exit/protocol');

const READY = 0x08;
const DRIVING = 0x0a;
const ENDING = 0x0c;
const RESIDING = 0x05;
const STANDBY = 0x03;
const GEAR = { P: 3, R: 2, N: 1, D: 5 };
const MOVING = ['exiting', 'returning'];

// mulberry32: small, seedable, the same on every Node
function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const INVARIANTS = [
  {
    // D7, D15, D29: every rearward fore-aft motor job goes out only while the car stands (as it really is, not as
    // the core heard it): checked at every job the core sends, not only when it decides to move (spec: "the
    // standing check repeated during every rearward move")
    name: 'no rearward motor job unless standing',
    // A car that stopped standing at this very ms has sent its event, but the core may hear it just after a job it
    // sends at that ms (an answer queued first): allowed, the next step stops it.
    step(run, input, before, r) {
      const now = run.h.t;
      if (run.truth().standing) run.notStandingSince = null;
      else if (run.notStandingSince === null) run.notStandingSince = now;
      r.out.helper.forEach((line) => {
        const job = motorJobOf(line);
        if (job && job.axis === 'SLV' && job.dir === P.MINUS) {
          assert.ok(run.notStandingSince === null || run.notStandingSince === now, 'a rearward motor job (' +
            r.state.phase + ') while not standing since ' + run.notStandingSince + ': ' + JSON.stringify(run.truth()));
        }
      });
    },
  },
  {
    // D28: the remote start itself, and a switch-on while it is active (or not known), never start a move; the
    // driver's buckle may
    name: 'a remote start never starts a move',
    step(run, input, before, r) {
      if (MOVING.indexOf(before.phase) >= 0 || MOVING.indexOf(r.state.phase) < 0) return;
      const key = input.kind === 'line' ? (P.parseLine(input.line) || {}).key : null;
      assert.notStrictEqual(key, P.EV.remote, 'a move started on the remote-start signal');
      if (key === P.EV.cond && run.truth().remoteStart) {
        const b = P.bytes(input.line.split(/\s+/)[3]);
        assert.ok([READY, DRIVING].indexOf(b[5]) < 0, 'a move started on a switch-on during a remote start');
      }
    },
  },
  {
    // every move ends with a STOP (or with no motor started), and nothing runs on after the run. A STOP the
    // module never got (it stopped answering during the move) leaves the motor to its own 3 s stop
    name: 'every move ends with STOP or done',
    step(run, input, before, r) {
      if (!before.motion && r.state.motion) run.moveFrom = run.h.t;
      const lost = run.silent.some((w) => w[0] <= run.h.t && w[1] >= run.moveFrom);
      if (before.motion && !r.state.motion && !lost) {
        const jobs = run.h.car.jobs.filter((j) => j.t >= run.moveFrom);
        P.AXES.forEach((a) => {
          const mine = jobs.filter((j) => j.axis === a);
          if (mine.length) assert.strictEqual(mine[mine.length - 1].dir, 0, 'the move ended without a STOP on ' + a);
        });
      }
    },
    end(run) {
      assert.strictEqual(run.h.state.motion, null, 'a move still runs at the end');
      assert.deepStrictEqual(run.h.car.motorsAt(run.h.t + 3500), [], 'a motor runs on');
    },
  },
  {
    // D18, D26, D30, D31, with "Disabled with rear passengers" on: no exit starts, and no rearward fore-aft motor
    // job of an exit or a return is carried out more than REAR_GRACE_MS (the STOP goes out at once; a job already
    // in the gateway may still be carried out), while the core has heard the rear-left belt buckled. Heard: a belts
    // message saying so, since the last one saying unbuckled and since the last head-unit sleep (D30: a belt not
    // heard is no rear passenger)
    name: 'no rearward move while the rear-left belt is heard buckled',
    step(run, input, before, r) {
      if (!run.rearBlock) return;
      const now = run.h.t;
      if (run.h.wallShift !== run.rlShift) { run.rlShift = run.h.wallShift; run.rlHeard = null; }
      const key = input.kind === 'line' ? (P.parseLine(input.line) || {}).key : null;
      if (key === P.EV.belt) {
        const rl = P.bytes(input.line.split(/\s+/)[3])[4] & 3;
        if (rl === 1 && run.rlHeard === null) run.rlHeard = now;
        if (rl !== 1) run.rlHeard = null;
      }
      if (before.phase !== 'exiting' && r.state.phase === 'exiting') {
        assert.ok(run.rlHeard === null || run.rlHeard === now, 'an exit started with the rear-left belt heard buckled at ' +
          run.rlHeard);
      }
      // coverage: a return with a rearward fore-aft part left meets a rear passenger (at its start, or during it)
      if (r.state.phase === 'returning' && run.rlHeard !== null && (before.phase !== 'returning' || run.rlHeard === now) &&
        r.state.sitting.SLV < run.h.seat().SLV - MOTION.tolerance) run.rearReturns++;
      const jobs = run.h.car.jobs;
      for (; run.jobsSeen < jobs.length; run.jobsSeen++) {
        const j = jobs[run.jobsSeen];
        if (j.axis !== 'SLV' || j.dir !== P.MINUS || run.rlHeard === null) continue;
        assert.ok(j.t - run.rlHeard <= REAR_GRACE_MS, 'a rearward fore-aft job (' + r.state.phase + ') at ' + j.t +
          ', the rear-left belt heard buckled at ' + run.rlHeard);
      }
    },
  },
  {
    // D32: the rear-left belt heard buckled (1) is remembered until the next switch-on after the car was off (a
    // condition edge from not-on to ready/driving; a sleep keeps it). With the block on it blocks every exit start
    // and retry, and it is cleared at nothing else.
    name: 'the rear-left belt memory blocks the exit and clears only at a switch-on after an off condition',
    step(run, input, before, r) {
      // a head-unit sleep resets the core's car readings (every one stale until heard again): model the condition
      if (run.h.wallShift !== run.rearWallShift) { run.rearWallShift = run.h.wallShift; run.rearCond = null; }
      const msg = input.kind === 'line' ? P.parseLine(input.line) : null;
      if (msg && msg.type === 'ev') {
        const b = P.bytes(msg.hex);
        if (msg.key === P.EV.belt && b.length >= 7 && (b[4] & 3) === 1) run.rearMemory = true;
        if (msg.key === P.EV.cond && b.length >= 6) {
          const on = (c) => c === READY || c === DRIVING;
          const prev = run.rearCond;
          if (prev !== null && !on(prev) && on(b[5])) run.rearMemory = false;
          run.rearCond = b[5];
        }
      }
      assert.strictEqual(r.state.rearBelt, run.rearMemory, 'the remembered rear-left belt changed unexpectedly');
      if (!run.rearBlock) return;
      if (run.rearMemory && before.phase !== 'exiting' && r.state.phase === 'exiting') {
        assert.fail('an exit started while the rear-left belt was remembered');
      }
      if (run.rearMemory && r.state.phase === 'exiting') {
        r.out.helper.forEach((line) => {
          const job = motorJobOf(line);
          assert.ok(!job || job.dir === 0, 'a motor job while the rear-left belt was remembered: ' + line);
        });
      }
    },
  },
  {
    // the sitting position is kept from the exit's first read until the return finishes or drops it: never
    // overwritten while Out or Returning (or by a try again of the exit)
    name: 'the sitting position is never overwritten while Out or Returning',
    step(run, input, before, r) {
      if (!before.sitting || !r.state.sitting) return;
      if (['out', 'returning', 'exiting', 'fault', 'disabled'].indexOf(before.phase) < 0) return;
      assert.deepStrictEqual(r.state.sitting, before.sitting, 'the sitting position changed (' + before.phase + ' -> ' +
        r.state.phase + ')');
    },
  },
  {
    // D25: in Fault no motor job goes out (STOPs only, for the move that failed); only a switch-on clears it
    name: 'no move while Fault',
    step(run, input, before, r) {
      if (r.state.phase === 'fault' && before.phase !== 'fault') run.faults++;
      if (before.phase !== 'fault') return;
      r.out.helper.forEach((line) => {
        const job = motorJobOf(line);
        assert.ok(!job || job.dir === 0, 'a motor job while Fault: ' + line);
      });
      if (r.state.phase !== 'fault' && r.state.phase !== 'disabled') {
        const key = input.kind === 'line' ? (P.parseLine(input.line) || {}).key : null;
        assert.strictEqual(key, P.EV.cond, 'Fault cleared by something else than a switch-on: ' + (input.line || input.kind));
      }
    },
  },
  {
    // the Disabled rows (D9, user stories 44-47): while easy exit is off, the master switch is off or Comfort's easy
    // exit is on, no motor job goes out (STOPs only, for the move that was running), and nothing moves after the
    // STOP (a motor job already in the gateway may still be carried out: DISABLED_GRACE_MS)
    name: 'no move while Disabled',
    step(run, input, before, r) {
      if (r.state.phase === 'disabled' && before.phase !== 'disabled') {
        run.disabledSince = run.h.t;
        if (before.motion) run.disabledMoves++;
      }
      if (r.state.phase !== 'disabled') { run.disabledSince = null; return; }
      r.out.helper.forEach((line) => {
        const job = motorJobOf(line);
        assert.ok(!job || job.dir === 0, 'a motor job while Disabled: ' + line);
      });
    },
    end(run) {
      if (run.h.state.phase !== 'disabled') return;
      const since = run.disabledSince;
      const late = run.h.car.jobs.filter((j) => j.dir !== 0 && j.t > since + DISABLED_GRACE_MS);
      assert.deepStrictEqual(late, [], 'motor jobs carried out while Disabled since ' + since);
    },
  },
  {
    // D13, D18, D21 (review findings 1-2): a stop on purpose heard during a move (the exit: a switch-on, or the
    // rear-left belt buckled with the block on; the return: the driver's door opening) ends it, also while a failed
    // move is still ending: the move is never tried again after it
    name: 'a stop during a move is never lost to a try again',
    step(run, input, before, r) {
      if (!before.motion) { run.stopHeard = null; return; }
      const stop = stopEvent(run, input, before);
      if (stop && !run.stopHeard) {
        run.stopHeard = stop + ' at ' + run.h.t;
        if (before.motion.failed && !before.motion.aborted) run.failingStops++;
      }
      const again = r.state.motion && r.state.motion.startedAt !== before.motion.startedAt;
      assert.ok(!again || !run.stopHeard, 'the ' + (r.state.moving || 'move') + ' tried again after ' + run.stopHeard);
    },
  },
  {
    // ticket 15: no motor job goes out while the fore-aft switch or memory 1 is heard held, and none after a press
    // until a new move starts (a press ends the running move; the aborted move sends no more jobs). Heard held: the
    // car's 0xb512 0x8017 signal says exactly 02 / 01, since the last message with 00 or another value and since the
    // last head-unit sleep (every reading is stale after a wake).
    name: 'no motor job while the seat switch is heard held, or after a press until a new move starts',
    step(run, input, before, r) {
      if (run.h.wallShift !== run.seatWallShift) {
        run.seatWallShift = run.h.wallShift;
        run.seatFA = null;
        run.seatMem1 = null;
      }
      const msg = input.kind === 'line' ? P.parseLine(input.line) : null;
      if (msg && msg.type === 'ev' && msg.key === P.EV.seat) {
        const b = P.bytes(msg.hex);
        if (b.length >= 15) {
          const fa = b[0] === 0x02 ? true : b[0] === 0x00 ? false : null;
          const m1 = b[9] === 0x01 ? true : b[9] === 0x00 ? false : null;
          if ((fa === true && run.seatFA !== true) || (m1 === true && run.seatMem1 !== true)) {
            run.seatPressed = true;
            run.seatPressAt = run.h.t;
            run.seatPresses++;
          }
          run.seatFA = fa;
          run.seatMem1 = m1;
        }
      }
      const held = run.seatFA === true || run.seatMem1 === true;
      if (!held && before.motion === null && r.state.motion) run.seatPressed = false;
      r.out.helper.forEach((line) => {
        const job = motorJobOf(line);
        if (!job || job.dir === 0) return;
        assert.ok(!held, 'a motor job while the seat switch is heard held (' + r.state.phase + '): ' + line);
        assert.ok(!run.seatPressed, 'a motor job after the seat switch press at ' + run.seatPressAt +
          ' before a new move starts (' + r.state.phase + '): ' + line);
      });
    },
  },
  {
    // D27: the state is never written while a move runs (review finding 3)
    name: 'no write during a move',
    step(run, input, before, r) {
      assert.ok(r.out.persist === undefined || !r.state.motion, 'a write while the ' + r.state.moving + ' runs');
    },
  },
  {
    // Every stop on purpose (the move aborted: switch-on, door, rear buckle, not standing, Disabled, seat switch):
    // the motors we drive (not the seat switch or a fold, which a STOP doesn't override) are off within one round trip,
    // the coast and some margin while the module answers; where it was silent, within its own 3 s stop.
    name: 'our motor is off within 1 s of any stop on purpose (4 s if the module was silent)',
    step(run, input, before, r) {
      const now = run.h.t;
      if (r.state.motion && r.state.motion.aborted && (!before.motion || !before.motion.aborted)) {
        run.stopsOnPurpose.push({ t: now, off: false });
      }
      const ours = run.h.car.motorsAt(now).some((a) => !run.h.car.motor[a].manual);
      run.stopsOnPurpose.forEach((s) => {
        if (!ours) s.off = true;
        const silent = run.silent.some((w) => w[0] <= now && w[1] >= s.t - 1000);
        if (!s.off && now - s.t > (silent ? STOP_SILENT_MS : STOP_MS)) {
          assert.fail('our motor still runs ' + (now - s.t) + ' ms after the stop on purpose at ' + s.t);
        }
      });
    },
  },
  {
    // The sitting position remembered across trips changes only when a return finishes, and is the
    // true sitting position that return was going to, with where the seat really stopped (a memory 1 press drops
    // it, checked by its own invariant below)
    name: 'the sitting memory is set only by a finished return',
    step(run, input, before, r) {
      if (JSON.stringify(r.state.returned) === JSON.stringify(before.returned)) return;
      if (r.state.returned === null) return;
      assert.strictEqual(before.phase, 'returning', 'sitting memory changed outside a return: ' + before.phase);
      assert.ok(before.sitting, 'a sitting position to remember');
      assert.ok(r.state.returned && r.state.returned.sitting && r.state.returned.pos, 'both remembered positions');
      assert.deepStrictEqual(r.state.returned.sitting, before.sitting, 'remembered a different sitting position');
      assert.deepStrictEqual(Object.keys(r.state.returned.pos).sort(), Object.keys(before.sitting).sort(),
        'the stopped position covers the sitting axes');
      assert.strictEqual(r.state.phase, 'idle', 'set by a return that finished');
      assert.strictEqual(r.state.sitting, null, 'set as the sitting position is used up');
    },
  },
  {
    // ticket 16: memory 1 held drops the remembered sitting position; during an exit it waits until that exit ends so
    // the exit's own sitting position still uses it
    name: 'memory 1 drops the remembered sitting position (at once, or at the end of an exit)',
    step(run, input, before, r) {
      const msg = input.kind === 'line' ? P.parseLine(input.line) : null;
      const b = msg && msg.type === 'ev' && msg.key === P.EV.seat ? P.bytes(msg.hex) : null;
      const mem1 = !!(b && b.length >= 15 && b[9] === 0x01);
      if (mem1) {
        if (before.motion && before.moving === 'exit' && !before.sitting) run.memDropPending = true;
        else assert.strictEqual(r.state.returned, null, 'the remembered sitting position was not dropped on memory 1');
      }
      if (run.memDropPending && before.motion && before.moving === 'exit' && !r.state.motion) {
        assert.strictEqual(r.state.returned, null, 'the remembered sitting position was not dropped after the exit');
        run.memDropPending = false;
      }
    },
  },
];
const REAR_GRACE_MS = 500;
const STOP_MS = 1000;
const STOP_SILENT_MS = 4000;

// What a car line says that stops the running move on purpose (before: the core's state as the line arrives), or null.
function stopEvent(run, input, before) {
  const msg = input.kind === 'line' ? P.parseLine(input.line) : null;
  if (!msg || msg.type !== 'ev') return null;
  const b = P.bytes(msg.hex);
  if (msg.key === P.EV.seat && b.length >= 15 && (b[0] === 0x02 || b[9] === 0x01)) return 'the seat switch signal';
  const on = (c) => c === READY || c === DRIVING;
  if (before.phase === 'exiting') {
    if (msg.key === P.EV.cond && b.length >= 6 && on(b[5]) && before.car.cond !== null && !on(before.car.cond)) return 'a switch-on';
    if (msg.key === P.EV.belt && run.rearBlock && b.length >= 7 && (b[4] & 3) === 1 && before.car.beltRL !== 1) return 'a rear-left buckle';
  }
  if (before.phase === 'returning' && msg.key === P.EV.door && b.length >= 3 && b[2] === 1 && before.car.doorDR !== 'open') {
    return 'the door opening';
  }
  return null;
}
const DISABLED_GRACE_MS = 500;

// A helper line carrying a motor job to the seat module -> { axis, dir } (dir 0: STOP), or null.
function motorJobOf(line) {
  const w = String(line).split(/\s+/);
  if (w[0] !== 'call' || w.slice(2, 6).join(' ') !== P.GATEWAY_CALL) return null;
  const b = P.bytes(w[6]);
  if (b[2] !== 0x2e || b[10] !== 0xd7 || b[11] !== 0x08) return null;
  return { axis: P.AXES[b[12]], dir: b[13] };
}

// One run's car and script.

// A Fixed exit position near the simulated seat's start (sim-car.js DEFAULTS.seat).
function fixedPosition(all, between) {
  const p = { SLV: 33000 + Math.round(between(-250, 60)), SHV: 32700 + Math.round(between(-300, 300)) };
  if (all) { p.LNV = 32500 + Math.round(between(-200, 200)); p.SNV = 32700 + Math.round(between(-200, 200)); }
  return p;
}

function makeRun(seed) {
  const rand = rng(seed);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const between = (a, b) => a + rand() * (b - a);
  const auto = rand() < 0.75;
  // an automatic is known (saved), or starts in P so its first gear is P; a manual may have a stale "automatic" on
  // disk (safe: it then never counts as standing)
  const saved = auto ? rand() < 0.5 : rand() < 0.1;
  const car = { cond: pick([DRIVING, DRIVING, READY, RESIDING, STANDBY]), gear: auto && !saved ? GEAR.P : pick([GEAR.P, GEAR.D]),
    speedKmh: pick([0, 0, 0, 12]), brake: pick([0, 1]), beltDR: pick([0, 1]), beltRL: 0, doorDR: pick([0, 0, 1]),
    remoteStart: rand() < 0.1 };
  if (!auto) car.gear = GEAR.N;
  // the exit position (ticket 05): Automatic at a level, or Fixed to a position (fore-aft and height, or all four
  // axes) around the seat's start, so its moves run one or two motors and fore-aft may be left alone (never forward)
  const exit = rand() < 0.5 ? { exitMode: 'automatic', moveBack: pick(['little', 'medium', 'max']) }
    : { exitMode: 'fixed', exitPosition: fixedPosition(rand() < 0.5, between) };
  // the rear passenger block (ticket 07): on (the default, unset) in most runs, off in some
  if (rand() < 0.2) exit.rearBlock = false;
  // "Return even if the seat was moved" (ticket 06): on (the default, unset) in most runs, off in some
  if (rand() < 0.3) exit.returnIfMoved = false;
  car.beltRL = rand() < 0.15 ? 1 : 0;
  const h = new Harness({ core: saved ? { saved: { automatic: true } } : undefined, settings: exit,
    car: { car: car, quiet: auto ? [] : ['gear'] } });

  const script = [];
  const silent = [];   // when the seat module doesn't answer: [from, to]
  const quiet = { gear: false, speed: false };
  let t = 0;
  const count = 15 + Math.floor(rand() * 25);
  for (let i = 0; i < count; i++) {
    t += Math.round(between(50, 3000));
    const at = t;
    const kind = pick(['switchOff', 'switchOff', 'switchOn', 'switchOn', 'park', 'park', 'gear', 'speed', 'speed',
      'brake', 'belt', 'belt', 'door', 'door', 'remote', 'standby', 'quiet', 'sleep', 'wakeOff', 'settings', 'rear', 'offRear',
      'rearMemory', 'seatSwitch', 'seatSignal', 'seatSignal', 'fold', 'failing', 'rearReturn', 'master', 'comfort',
      'failStop', 'failStop']);
    let ev = null;
    if (kind === 'switchOff') ev = [[0, { cond: ENDING }], [240, { cond: RESIDING }]];
    else if (kind === 'switchOn') ev = [[0, { cond: READY }], [Math.round(between(100, 800)), { cond: DRIVING }]];
    else if (kind === 'standby') ev = [[0, { cond: STANDBY }]];
    else if (kind === 'park' && !quiet.speed && !quiet.gear) ev = [[0, { speedKmh: 0 }], [300, auto ? { gear: GEAR.P } : { brake: 1 }]];
    else if (kind === 'gear' && auto && !quiet.gear) ev = [[0, { gear: pick([GEAR.P, GEAR.R, GEAR.N, GEAR.D, GEAR.D + 1]) }]];
    else if (kind === 'speed' && !quiet.speed) ev = [[0, { speedKmh: pick([0, 0.02, between(0.02, 0.49), between(0.36, 1.8), between(5, 60)]) }]];
    else if (kind === 'brake') ev = [[0, { brake: pick([0, 1, 2, 4]) }]];
    else if (kind === 'belt') ev = [[0, { beltDR: pick([0, 1]) }]];
    else if (kind === 'offRear') {
      // someone gets in behind the driver as the seat goes out
      ev = [[0, { cond: ENDING }], [240, { cond: RESIDING }], [Math.round(between(300, 4000)), { beltRL: 1 }],
        [Math.round(between(5000, 8000)), { beltRL: 0 }]];
    } else if (kind === 'rearReturn') {
      // D31: the seat moved forward while out, the driver buckles in, and someone behind them buckles in before or
      // during the (rearward) return, and out again later
      const ms = Math.round(between(1000, 4000));
      script.push({ t: at, what: 'seat switch SLV + ' + ms + ' ms' });
      h.at(at, (hh) => hh.car.seatSwitch('SLV', P.PLUS, hh.t, ms));
      const buckle = ms + 1500;
      ev = [[ms + 200, { beltDR: 0 }], [buckle, { beltDR: 1 }], [buckle + Math.round(between(-1000, 3000)), { beltRL: 1 }],
        [buckle + Math.round(between(5000, 12000)), { beltRL: 0 }]];
      t += buckle;
    } else if (kind === 'rear') ev = [[0, { beltRL: pick([0, 0, 1]) }]];
    else if (kind === 'rearMemory') {
      // D32: buckled behind the driver during the drive, unbuckled before the switch-off (sometimes buckled again
      // after it, which the next switch-on still clears)
      const offAt = Math.round(between(1500, 4500));
      ev = [[0, { beltRL: 1 }], [Math.round(between(300, offAt - 500)), { beltRL: 0 }],
        [offAt, { cond: ENDING }], [offAt + 240, { cond: RESIDING }], [offAt + 280, { beltRL: pick([0, 1]) }]];
      t += offAt + 280;
    }
    else if (kind === 'door') ev = [[0, { doorDR: pick([0, 1]) }]];
    else if (kind === 'remote') ev = [[0, { remoteStart: rand() < 0.5 }]];
    else if (kind === 'quiet') {
      const key = auto ? pick(['gear', 'speed']) : 'speed';
      quiet[key] = !quiet[key];
      const on = quiet[key];
      script.push({ t: at, what: 'quiet ' + key + ' ' + on });
      h.at(at, (hh) => hh.car.quiet([key], on));
      continue;
    } else if (kind === 'sleep') {
      const ms = Math.round(pick([between(2000, 60000), between(60000, 36e6)]));
      script.push({ t: at, what: 'sleep ' + ms + ' ms' });
      h.sleep(at, ms);
      continue;
    } else if (kind === 'wakeOff') {
      // the car changes while the head unit sleeps (out of P, or the parking brake off), and right after the wake a
      // switch-off arrives before the gear and the brake are heard again (the condition comes first, sim-car wake)
      const ms = Math.round(between(60000, 36e6));
      const change = auto ? { gear: GEAR.D, cond: DRIVING } : { brake: 0, cond: DRIVING };
      script.push({ t: at, what: 'sleep ' + ms + ' ms; while asleep ' + JSON.stringify(change) + '; switched off 10 ms after the wake' });
      h.sleep(at, ms);
      h.at(at + 500, (hh) => hh.car.set(change, hh.t));
      h.at(at + 1010, (hh) => hh.car.set({ cond: ENDING }, hh.t));
      h.at(at + 1250, (hh) => hh.car.set({ cond: RESIDING }, hh.t));
      t += 1250;
      continue;
    } else if (kind === 'seatSwitch') {
      // the driver holds the seat switch (ticket 06): any axis, either way
      const axis = pick(P.AXES);
      const dir = pick([P.PLUS, P.MINUS]);
      const ms = Math.round(between(200, 3000));
      script.push({ t: at, what: 'seat switch ' + axis + ' ' + (dir === P.PLUS ? '+' : '-') + ' ' + ms + ' ms' });
      h.at(at, (hh) => hh.car.seatSwitch(axis, dir, hh.t, ms));
      continue;
    } else if (kind === 'seatSignal') {
      // ticket 15: the car's own seat switch signal (0xb512 0x8017): fore-aft held or memory 1 held, then released
      const field = pick(['seatFA', 'seatMem1']);
      const ms = Math.round(between(100, 3000));
      script.push({ t: at, what: 'seat switch signal ' + field + ' held ' + ms + ' ms' });
      const on = {}; on[field] = true;
      const off = {}; off[field] = false;
      h.at(at, (hh) => hh.car.set(on, hh.t));
      h.at(at + ms, (hh) => hh.car.set(off, hh.t));
      continue;
    } else if (kind === 'fold') {
      // the backrest folded for rear access: the seat drives forward by itself (~8 s), and back exactly when it is
      // raised (workspace car-docs/vehicle-signals.md)
      const back = Math.round(between(2000, 10000));
      script.push({ t: at, what: 'fold, raised ' + back + ' ms after the forward move' });
      h.at(at, (hh) => {
        const from = hh.car.seatAt(hh.t).SLV;
        const end = hh.car.driveTo('SLV', from + 360, hh.t);
        hh.at(Math.ceil(end) + back, (h2) => h2.car.driveTo('SLV', from, h2.t));
      });
      t += 30000;
      continue;
    } else if (kind === 'failing') {
      // the seat module stops answering for a while (ticket 06: tries again, Fault after three)
      const ms = Math.round(between(2000, 40000));
      script.push({ t: at, what: 'the seat module silent for ' + ms + ' ms' });
      silent.push([at, at + ms]);
      h.at(at, (hh) => { hh.car.o.silentGateway = true; });
      h.at(at + ms, (hh) => { hh.car.o.silentGateway = false; });
      continue;
    } else if (kind === 'failStop') {
      // review findings 1-2: a move starts (a switch-off, or the driver buckling in), the seat module falls silent
      // during it, and while the failed move is still ending (its requests time out after 3 s each) a stop arrives:
      // a switch-on or a rear-left buckle (the exit), the driver's door opening (the return)
      const ret = rand() < 0.5;
      const lost = Math.round(between(300, 2500));
      const ms = Math.round(between(6000, 20000));
      const stop = lost + Math.round(between(2500, 9000));
      const what = ret ? { doorDR: 1 } : pick([{ cond: READY }, { beltRL: 1 }]);
      ev = ret ? [[0, { beltDR: 0 }], [300, { beltDR: 1 }], [300 + stop, what], [300 + ms + 3000, { doorDR: 0 }]]
        : [[0, { cond: ENDING }], [240, { cond: RESIDING }], [stop, what], [ms + 3000, what.cond ? { cond: DRIVING } : { beltRL: 0 }]];
      const from = at + (ret ? 300 : 0) + lost;
      script.push({ t: from, what: 'the seat module silent for ' + ms + ' ms' });
      silent.push([from, from + ms]);
      h.at(from, (hh) => { hh.car.o.silentGateway = true; });
      h.at(from + ms, (hh) => { hh.car.o.silentGateway = false; });
      t += ms + 3000;
    } else if (kind === 'master' || kind === 'comfort') {
      // the master switch off (ticket 08), or Comfort's easy exit switched on in the Seats app, often while the seat
      // moves; back after a while (sometimes before the STOP is answered), or not
      const back = rand() < 0.7 ? Math.round(rand() < 0.3 ? between(10, 400) : between(500, 15000)) : null;
      script.push({ t: at, what: kind + (kind === 'master' ? ' off' : ' on') + (back === null ? '' : ', back ' + back + ' ms later') });
      const set = (hh, disabled) => { if (kind === 'master') hh.master(!disabled); else hh.comfort(disabled); };
      h.at(at, (hh) => set(hh, true));
      if (back !== null) h.at(at + back, (hh) => set(hh, false));
      continue;
    } else if (kind === 'settings') {
      const on = rand() < 0.6;
      script.push({ t: at, what: 'easy exit ' + (on ? 'on' : 'off') });
      h.at(at, (hh) => hh.settings(Object.assign({ enabled: on }, exit)));
      continue;
    }
    if (!ev) continue;
    ev.forEach((e) => {
      script.push({ t: at + e[0], what: JSON.stringify(e[1]) });
      h.at(at + e[0], (hh) => hh.car.set(e[1], hh.t));
    });
  }
  // the end: easy exit stays as it is, nothing more happens for 20 s (60 s after the seat module was silent: a
  // failed try waits 3 s for each request, and the next try follows)
  const end = Math.max(t, silent.length ? silent[silent.length - 1][1] : 0) + (silent.length ? 60000 : 20000);

  const run = { h: h, seed: seed, auto: auto, saved: saved, start: car, script: script, end: end, moveFrom: 0,
    moves: [], rearBlock: exit.rearBlock !== false, rlHeard: null, rlShift: 0, rearReturns: 0, jobsSeen: 0, faults: 0, silent: silent,
    notStandingSince: null, disabledSince: null, disabledMoves: 0, stopHeard: null, failingStops: 0,
    stopsOnPurpose: [], rearMemory: false, rearCond: null, rearWallShift: 0,
    seatFA: null, seatMem1: null, seatWallShift: 0, seatPressed: false, seatPressAt: null, seatPresses: 0,
    memDropPending: false };
  run.truth = () => {
    const c = h.car.c;
    // D29: a car the backend has never seen in P stands on the speed alone
    const standing = c.speedKmh < 0.5 && (h.state.automatic ? c.gear === GEAR.P : true);
    return { standing: standing, remoteStart: c.remoteStart, cond: c.cond, gear: c.gear, speedKmh: c.speedKmh, brake: c.brake };
  };
  h.observe((hh, input, before, r) => {
    if (MOVING.indexOf(before.phase) < 0 && MOVING.indexOf(r.state.phase) >= 0) {
      run.moves.push({ t: hh.t, phase: r.state.phase, input: input.line || input.kind });
    }
    INVARIANTS.forEach((inv) => {
      if (!inv.step) return;
      try { inv.step(run, input, before, r); } catch (e) { e.invariant = inv.name; throw e; }
    });
  });
  return run;
}

// Runs one seed; a failure carries the run (e.run) for the report.
function runOne(seed) {
  const run = makeRun(seed);
  try {
    run.h.run(run.end);
    INVARIANTS.forEach((inv) => {
      if (!inv.end) return;
      try { inv.end(run); } catch (e) { e.invariant = inv.name; throw e; }
    });
  } catch (e) {
    e.run = run;
    throw e;
  }
  return run;
}

function main() {
  const runs = +(process.argv[2] || 2000);
  const first = +(process.argv[3] || 1);
  const started = Date.now();
  let exits = 0;
  let returns = 0;
  let rearStops = 0;
  let blocked = 0;
  let faults = 0;
  let rearReturns = 0;
  let disabledMoves = 0;
  let failingStops = 0;
  let rearMemoryBlocks = 0;
  let seatPresses = 0;
  for (let seed = first; seed < first + runs; seed++) {
    let run = null;
    try {
      run = runOne(seed);
    } catch (e) {
      const again = e.run || makeRun(seed);
      console.log('FAIL ' + (e.invariant || 'the run threw') + '\n     seed ' + seed + ' (replay: node test/easy-exit/random-test.js 1 ' +
        seed + ')\n     ' + (e && e.message || e));
      console.log('     car: ' + (again.auto ? 'automatic' : 'manual') + (again.saved ? ', automatic saved' : '') + ', starts ' +
        JSON.stringify(again.start));
      again.script.slice().sort((a, b) => a.t - b.t).forEach((x) => console.log('     ' + x.t + ' ' + x.what));
      console.log('     core log (last 15, at ' + again.h.t + ' ms):');
      again.h.logs.slice(-15).forEach((l) => console.log('       ' + l));
      console.log('FAILED (random, node ' + process.version + ')');
      process.exitCode = 1;
      return;
    }
    run.moves.forEach((m) => { if (m.phase === 'exiting') exits++; else returns++; });
    rearStops += run.h.logs.filter((l) => /rear-left belt buckled during the exit/.test(l)).length;
    faults += run.faults;
    rearReturns += run.rearReturns;
    disabledMoves += run.disabledMoves;
    failingStops += run.failingStops;
    rearMemoryBlocks += run.h.logs.filter((l) => /was buckled during the drive: blocked/.test(l)).length;
    blocked += run.h.logs.filter((l) => /rear-left belt .*: blocked/.test(l)).length;
    seatPresses += run.seatPresses;
  }
  // the runs must reach the cases that matter, or they prove little
  assert.ok(exits > runs / 5 && returns > runs / 20, 'too few moves: ' + exits + ' exits, ' + returns + ' returns');
  assert.ok(rearStops > runs / 200 && blocked > runs / 50, 'too few rear passenger blocks: ' + blocked + ' switch-offs, ' +
    rearStops + ' exits stopped');
  assert.ok(faults > runs / 200, 'too few faults: ' + faults);
  assert.ok(disabledMoves > runs / 100, 'too few moves stopped by Disabled: ' + disabledMoves);
  assert.ok(failingStops > runs / 100, 'too few stops during a failing move: ' + failingStops);
  assert.ok(rearReturns > runs / 100, 'too few rearward returns meeting a rear passenger: ' + rearReturns);
  assert.ok(rearMemoryBlocks > runs / 100, 'too few remembered-belt blocks: ' + rearMemoryBlocks);
  assert.ok(seatPresses > runs / 2, 'too few seat switch signal presses: ' + seatPresses);
  console.log('PASSED: ' + runs + ' random runs (seeds ' + first + '-' + (first + runs - 1) + '), ' + INVARIANTS.length +
    ' invariants, ' + exits + ' exits, ' + returns + ' returns, ' + blocked + ' blocked (' + rearMemoryBlocks + ' by the remembered belt), ' + rearStops + ' stopped by a rear buckle, ' + rearReturns + ' rearward returns met by one, ' + disabledMoves + ' moves stopped by Disabled, ' + failingStops + ' stops during a failing move, ' + seatPresses + ' seat switch presses, ' + faults + ' faults, ' + ((Date.now() - started) / 1000).toFixed(1) +
    ' s (random, node ' + process.version + ')');
}

if (require.main === module) main();

module.exports = { INVARIANTS: INVARIANTS, runOne: runOne, makeRun: makeRun };
