#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit's safety invariants over random event sequences. Each run is a seeded random car (an automatic or a manual) and a random script of what the car and the driver
// and passenger do: switch on and off, gears, speeds, parking brake, all belts and passenger occupancy, doors, remote
// starts, signals going silent, head-unit sleeps, steps of the wall clock with no sleep, easy exit switched off and on (per seat), the master switch and
// Comfort's easy exit, and a driver profile recall seen by nobody (the seat moves by itself). It runs against the
// pure core in virtual time (harness.js, sim-car.js), both seats sharing one
// gateway, and every invariant is checked after every core step and at the end of the run. A failure prints its seed,
// the script and the core's last log lines; the same seed replays it. Also the rear-left/rear-right belts and the
// rear passenger block setting of each seat, the belt memories that clear only at a switch-on after the car was off, stops
// arriving while a failed move is still ending, seat switch signal and passenger rules, driver profile changes
// (0x100b 0x8004: the known numbers 0-6 and 10, and 14 and 15), front backrest folds during either seat's exit
// (the seat driving forward by itself), and folds while Out with a buckle during the seat module's drive back (its own
// position events 0xb512 0x800a / 0x8007, and the fold's Check Control ID in 0xb51b 0x801c while the car is on), and
// the driver getting out with the car on or a remote start running (unbuckled with the door open in P).
//
//   node test/easy-exit/random-test.js [runs] [first seed]       defaults: 2000 runs, seed 1: the gate before a PR
//   node test/easy-exit/random-test.js --quick [runs] [first]    200 runs: coverage reported, not asserted
//
// The seeds are split over child_process.fork workers, handed out in chunks of up to 10; their counters are summed
// and the coverage is checked on the total, so the output is the same as one process's (a failure: the lowest
// failing seed). Workers: AUTOMATIONS_TEST_JOBS (1 = serial, in this process), else 6 in a container (/.dockerenv or
// /run/.containerenv; at most its CPUs), else this machine's CPUs - 2; never more than runs. A line starting
// "# random-test: " says how many and why. Test hook (test/easy-exit/random-test-test.js):
// AUTOMATIONS_RANDOM_FAIL_SEEDS=7,12 fails those seeds; crash:<seed> exits the process running it.
//
// Adding an invariant (later tickets): push { name, step(run, input, before, r), end(run) } onto INVARIANTS (both
// optional); throw (assert) to fail. run: { h (the Harness), seed, auto (the car is an automatic), truth() (the car as
// it is now: standing, remoteStart and its raw values), script, moves: [{ t, phase, input }] (each move's start) }.
// Plain node, no dependencies; Node 8.16.2 too.
'use strict';

const MOTION = require('../../lib/easy-exit/motion').DEFAULTS;

const assert = require('assert');
const fork = require('child_process').fork;
const Harness = require('./harness').Harness;
const workerCount = require('../jobs').workerCount;
const P = require('../../lib/easy-exit/protocol');
const signals = require('../../lib/easy-exit/signals');

const READY = 0x08;
const DRIVING = 0x0a;
const ENDING = 0x0c;
const RESIDING = 0x05;
const STANDBY = 0x03;
const GEAR = { P: 3, R: 2, N: 1, D: 5 };
const SEATS = ['driver', 'passenger'];
const MOVING = ['exiting', 'returning'];

// The core's log line for the driver's exit on unbuckling with the door open.
const UNBUCKLED_EXIT = /^unbuckled with the door open in P(?: for \d+\.\d s)?: exit$/;

function seatState(st, seat) { return seat === 'driver' ? st : st.passenger; }

// What the driver getting out is told by, as last heard (null: not since the readings started), since when its exit
// waits for the seat module, and whether it is used up. remoteSure: the remote start, or the car on, heard since the
// readings started (a value kept from before a sleep may be old).
function freshLeave(remote) {
  return { on: null, remote: remote, remoteSure: false, speed: null, gear: null, gearAt: null, door: null, belt: null,
    waitSince: null, used: true };
}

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
    // every rearward fore-aft motor job goes out only while the car stands (as it really is, not as
    // the core heard it): checked at every job the core sends, not only when it decides to move (the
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
            job.seat + ', ' + r.state.phase + ') while not standing since ' + run.notStandingSince + ': ' +
            JSON.stringify(run.truth()));
        }
      });
    },
  },
  {
    // a remote start alone never moves a seat: no move starts on its signal (but the exit on unbuckling, which
    // that very line may complete: its own invariant below), and the driver's return starts only with the driver heard
    // buckled or the car heard on (the waiting rest of a return apart)
    name: 'a remote start alone never starts a move',
    step(run, input, before, r) {
      SEATS.forEach((seat) => {
        const b = seatState(before, seat), a = seatState(r.state, seat);
        if (MOVING.indexOf(b.phase) >= 0 || MOVING.indexOf(a.phase) < 0) return;
        const key = input.kind === 'line' ? (P.parseLine(input.line) || {}).key : null;
        if (!r.out.log.some((l) => UNBUCKLED_EXIT.test(l))) {
          assert.notStrictEqual(key, P.EV.remote, seat + ': a move started on the remote-start signal');
        }
        if (seat === 'driver' && a.phase === 'returning' && !b.resume) {
          const c = r.state.car;
          assert.ok(c.beltDR === 1 || c.cond === READY || c.cond === DRIVING, 'a driver return with nobody buckled and the car off: ' +
            JSON.stringify(run.truth()));
        }
      });
    },
  },
  {
    // the driver's exit starts at a switch-off, or once the driver has been heard unbuckled with the door open, in P,
    // still, the car on or a remote start active, on a car that has reported P: once after each time something is heard
    // to rule that out (since a helper start or a wake), and in that very step, unless it is skipped or waits for the
    // seat module. Decoded here from the raw lines
    name: 'the driver\'s exit starts only at a switch-off or at once after unbuckling with the door open in P',
    step(run, input, before, r) {
      const now = run.h.t;
      if (input.kind === 'helper') run.leave = freshLeave(null);
      else if (run.wakes !== run.leaveWakes) run.leave = freshLeave(run.leave.remote);
      run.leaveWakes = run.wakes;
      const v = run.leave;
      const msg = input.kind === 'line' ? P.parseLine(input.line) : null;
      const b = msg && msg.type === 'ev' ? P.bytes(msg.hex) : [];
      if (b.length) {
        if (msg.key === P.EV.cond) v.on = b[5] === READY || b[5] === DRIVING;
        if (msg.key === P.EV.remote) v.remote = b[5] === 2;
        if (msg.key === P.EV.remote || v.on) v.remoteSure = true;
        if (msg.key === P.EV.speed) v.speed = b[0] === 0xff && b[1] === 0xff ? null : (b[0] * 256 + b[1]) / 64;
        if (msg.key === P.EV.gear) { v.gear = b[0]; v.gearAt = now; }
        if (msg.key === P.EV.door) v.door = b[2];
        if (msg.key === P.EV.belt) v.belt = crc3530(b) === b[0] && (b[1] & 15) !== 15 ? b[2] & 3 : null;
      }
      if (v.belt === 1 || v.door === 0 || (v.on === false && v.remote !== true && v.remoteSure) ||
        (v.gear !== null && v.gear !== GEAR.P) || (v.speed !== null && v.speed >= 0.5)) { v.used = false; v.waitSince = null; }
      const holds = v.belt === 0 && v.door === 1 && (v.on === true || v.remote === true) && v.speed !== null && v.speed < 0.5 &&
        v.gear === GEAR.P && now - v.gearAt <= 2000 && r.state.automatic;
      const start = r.out.log.filter((l) => UNBUCKLED_EXIT.test(l))[0];
      if (start) {
        assert.ok(holds, start + ': the driver isn\'t getting out: ' + JSON.stringify(v));
        assert.strictEqual(/ for \d/.test(start), v.waitSince !== null, start + ': waited since ' + v.waitSince);
        assert.ok(!v.used, start + ': a second exit, or one with nothing heard to rule it out before');
        assert.ok(v.waitSince === null || now - v.waitSince <= 20000, start + ': waited since ' + v.waitSince + ', now ' + now);
        run.leaveExits++;
      }
      // an exit, or one skipped (blocked, the switch held, Out already): used up either way
      // (one that only waits for the seat module is not)
      if (r.out.log.some((l) => /^unbuckled with the door open in P.*(: exit|: no exit|: blocked, no exit)$/.test(l))) v.used = true;
      if (r.out.log.some((l) => /: the exit waits for the seat module/.test(l))) {
        assert.strictEqual(v.waitSince, null, 'the wait for the seat module began again');
        v.waitSince = now;
        run.leaveWaits++;
      }
      const bd = seatState(before, 'driver'), ad = seatState(r.state, 'driver');
      if (holds && ad.phase === 'disabled') v.used = true;
      if (holds && input.kind === 'line') {
        assert.ok(v.used || v.waitSince !== null, 'the driver is getting out, and no exit, skip or wait came of it: ' +
          JSON.stringify(v));
      }
      if (bd.phase !== 'exiting' && ad.phase === 'exiting') {
        assert.ok(start || (msg && msg.key === P.EV.cond && v.on === false), 'a driver exit at neither: ' + (input.line || input.kind));
      }
      if (r.out.log.some((l) => /^unbuckled with the door open for \d+\.\d s, waiting for the seat module: no exit/.test(l))) run.leaveDropped++;
      if (r.out.log.indexOf('the driver buckled during the exit: stop') >= 0) run.leaveBuckles++;
    },
  },
  {
    // every move ends with a STOP (or with no motor started), and nothing runs on after the run. A STOP the
    // module never got (it stopped answering during the move) leaves the motor to its own 3 s stop
    name: 'every move ends with STOP or done',
    step(run, input, before, r) {
      const now = run.h.t;
      SEATS.forEach((seat) => {
        const b = seatState(before, seat), a = seatState(r.state, seat);
        if (!b.motion && a.motion) run.moveFrom[seat] = now;
        const lost = run.silent.some((w) => w[0] <= now && w[1] >= run.moveFrom[seat]);
        if (b.motion && !a.motion && !lost) {
          const jobs = run.h.car.jobs.filter((j) => j.seat === seat && j.t >= run.moveFrom[seat]);
          P.AXES.forEach((axis) => {
            const mine = jobs.filter((j) => j.axis === axis);
            if (mine.length) assert.strictEqual(mine[mine.length - 1].dir, 0, seat + ': the move ended without a STOP on ' + axis);
          });
        }
      });
    },
    end(run) {
      SEATS.forEach((seat) => assert.strictEqual(seatState(run.h.state, seat).motion, null, seat + ': a move still runs at the end'));
      assert.deepStrictEqual(run.h.car.motorsAt(run.h.t + 3500), [], 'a motor runs on');
    },
  },
  {
    // with that seat's "Disabled with rear passengers" on: no exit starts, and no rearward fore-aft
    // motor job of that seat's exit or return is carried out more than REAR_GRACE_MS after its rear belt is heard
    // buckled (the STOP goes out at once; a job already in the gateway may still be carried out). Heard: a belts
    // message saying so for that seat (rear-left for the driver, rear-right for the passenger), since the last one
    // saying unbuckled and since the last head-unit sleep.
    name: 'no rearward move while the rear belt behind the seat is heard buckled',
    step(run, input, before, r) {
      const now = run.h.t;
      if (run.wakes !== run.rlShift) { run.rlShift = run.wakes; run.rlHeard = null; run.rrHeard = null; }
      const key = input.kind === 'line' ? (P.parseLine(input.line) || {}).key : null;
      if (key === P.EV.belt) {
        const b = P.bytes(input.line.split(/\s+/)[3]);
        const rl = b[4] & 3, rr = b[5] & 3;
        if (rl === 1 && run.rlHeard === null) run.rlHeard = now;
        if (rl !== 1) run.rlHeard = null;
        if (rr === 1 && run.rrHeard === null) run.rrHeard = now;
        if (rr !== 1) run.rrHeard = null;
      }
      const heardOf = (seat) => (seat === 'driver' ? run.rlHeard : run.rrHeard);
      SEATS.forEach((seat) => {
        if (!run.rearBlock[seat]) return;
        const b = seatState(before, seat), a = seatState(r.state, seat);
        const heard = heardOf(seat);
        if (b.phase !== 'exiting' && a.phase === 'exiting') {
          assert.ok(heard === null || heard === now, seat + ': an exit started with its rear belt heard buckled at ' + heard);
        }
        // coverage: a return of that seat with a rearward fore-aft part left meets a rear passenger
        if (a.phase === 'returning' && heard !== null && (b.phase !== 'returning' || heard === now) &&
          a.sitting && a.sitting.SLV < run.h.car.seatAt(run.h.t, seat).SLV - MOTION.tolerance) run.rearReturns++;
      });
      const jobs = run.h.car.jobs;
      for (; run.jobsSeen < jobs.length; run.jobsSeen++) {
        const j = jobs[run.jobsSeen];
        if (j.axis !== 'SLV' || j.dir !== P.MINUS || !run.rearBlock[j.seat]) continue;
        const heard = heardOf(j.seat);
        if (heard === null || heard === undefined) continue;
        assert.ok(j.t - heard <= REAR_GRACE_MS, 'a rearward fore-aft job (' + j.seat + ') at ' + j.t +
          ', its rear belt heard buckled at ' + heard);
      }
    },
  },
  {
    // a rear-left belt (driver) / rear-right belt (passenger) heard buckled (1) is remembered per seat
    // until the next switch-on after the car was off (a condition edge from not-on to ready/driving; a sleep keeps
    // it). With that seat's block on it blocks that seat's exit start and retry, and it is cleared at nothing else.
    name: 'each rear belt memory blocks its seat and clears only at a switch-on after an off condition',
    step(run, input, before, r) {
      if (run.wakes !== run.rearWallShift) { run.rearWallShift = run.wakes; run.rearCond = null; }
      const msg = input.kind === 'line' ? P.parseLine(input.line) : null;
      if (msg && msg.type === 'ev') {
        const b = P.bytes(msg.hex);
        if (msg.key === P.EV.belt && b.length >= 7) {
          if ((b[4] & 3) === 1) run.rearMemory.driver = true;
          if ((b[5] & 3) === 1) run.rearMemory.passenger = true;
        }
        if (msg.key === P.EV.cond && b.length >= 6) {
          const on = (c) => c === READY || c === DRIVING;
          const prev = run.rearCond;
          if (prev !== null && !on(prev) && on(b[5])) { run.rearMemory.driver = false; run.rearMemory.passenger = false; }
          run.rearCond = b[5];
        }
      }
      assert.strictEqual(r.state.rearBelt, run.rearMemory.driver, 'the remembered rear-left belt changed unexpectedly');
      assert.strictEqual(r.state.passenger.rearBelt, run.rearMemory.passenger, 'the remembered rear-right belt changed unexpectedly');
      SEATS.forEach((seat) => {
        if (!run.rearBlock[seat]) return;
        const b = seatState(before, seat), a = seatState(r.state, seat);
        if (run.rearMemory[seat] && b.phase !== 'exiting' && a.phase === 'exiting') {
          assert.fail(seat + ': an exit started while its rear belt was remembered');
        }
        if (run.rearMemory[seat] && a.phase === 'exiting') {
          r.out.helper.forEach((line) => {
            const job = motorJobOf(line);
            if (job && job.seat === seat) assert.ok(!job || job.dir === 0, seat + ': a motor job while its rear belt was remembered: ' + line);
          });
        }
      });
    },
  },
  {
    // the first sitting position is kept from the exit's first read until the return finishes or drops it: never
    // overwritten while Out or Returning (or by a try again of the exit), for either seat
    name: 'sitting positions are never overwritten while Out or Returning',
    step(run, input, before, r) {
      SEATS.forEach((seat) => {
        const b = seatState(before, seat), a = seatState(r.state, seat);
        if (!b.sitting || !a.sitting) return;
        if (['out', 'returning', 'exiting', 'fault', 'disabled'].indexOf(b.phase) < 0) return;
        assert.deepStrictEqual(a.sitting, b.sitting, seat + ': the sitting position changed (' + b.phase + ' -> ' + a.phase + ')');
      });
    },
  },
  {
    // in Fault no motor job for that seat goes out (STOPs only, for the move that failed); only a switch-on
    // clears it
    name: 'no move while Fault',
    step(run, input, before, r) {
      SEATS.forEach((seat) => {
        const b = seatState(before, seat), a = seatState(r.state, seat);
        if (a.phase === 'fault' && b.phase !== 'fault') run.faults++;
        if (b.phase !== 'fault') return;
        r.out.helper.forEach((line) => {
          const job = motorJobOf(line);
          if (job && job.seat === seat) assert.ok(job.dir === 0, seat + ': a motor job while Fault: ' + line);
        });
        if (a.phase !== 'fault' && a.phase !== 'disabled') {
          const key = input.kind === 'line' ? (P.parseLine(input.line) || {}).key : null;
          assert.strictEqual(key, P.EV.cond, seat + ': Fault cleared by something else than a switch-on: ' + (input.line || input.kind));
        }
      });
    },
  },
  {
    // the Disabled rows: while a seat is off, the master switch is off or Comfort's easy exit is on, no
    // motor job for that seat goes out (STOPs only, for the move that was running), and nothing moves after the STOP
    // (a motor job already in the gateway may still be carried out: DISABLED_GRACE_MS)
    name: 'no move while Disabled',
    step(run, input, before, r) {
      SEATS.forEach((seat) => {
        const b = seatState(before, seat), a = seatState(r.state, seat);
        if (a.phase === 'disabled' && b.phase !== 'disabled') {
          run.disabledSince[seat] = run.h.t;
          if (b.motion) run.disabledMoves++;
        }
        if (a.phase !== 'disabled') { run.disabledSince[seat] = null; return; }
        r.out.helper.forEach((line) => {
          const job = motorJobOf(line);
          if (job && job.seat === seat) assert.ok(job.dir === 0, seat + ': a motor job while Disabled: ' + line);
        });
      });
    },
    end(run) {
      SEATS.forEach((seat) => {
        if (seatState(run.h.state, seat).phase !== 'disabled') return;
        const since = run.disabledSince[seat];
        const late = run.h.car.jobs.filter((j) => j.seat === seat && j.dir !== 0 && j.t > (since === null ? 0 : since) + DISABLED_GRACE_MS);
        assert.deepStrictEqual(late, [], seat + ': motor jobs carried out while Disabled since ' + since);
      });
    },
  },
  {
    // a stop on purpose heard during a move of that seat ends it, also
    // while a failed move is still ending: the same move is never tried again after it
    name: 'a stop during a move is never lost to a try again',
    step(run, input, before, r) {
      SEATS.forEach((seat) => {
        const b = seatState(before, seat), a = seatState(r.state, seat);
        if (!b.motion) { run.stopHeard[seat] = null; return; }
        const stop = stopEvent(run, input, before, seat);
        if (stop && !run.stopHeard[seat]) {
          run.stopHeard[seat] = stop + ' at ' + run.h.t;
          if (b.motion.failed && !b.motion.aborted) run.failingStops++;
        }
        // A: a new unbuckling after the passenger's buckle stopped an exit is a new exit trigger,
        // not a lost stop
        if (run.stopHeard[seat] && seat === 'passenger' && input.kind === 'line' && r.state.car.beltPS === 0 &&
          /passenger buckling/.test(run.stopHeard[seat])) run.stopHeard[seat] = null;
        // A: unbuckling again before a stopped passenger exit has ended starts a new exit, not a
        // lost stop, even when the move ends in the same step it is heard
        if (run.stopHeard[seat] && seat === 'passenger' && b.motion.aborted && b.phase === 'exiting' &&
          a.motion && a.moving === 'exit' && a.motion.startedAt !== b.motion.startedAt) run.stopHeard[seat] = null;
        // a different move (an exit that ended and returned in the same step, or a move that ended) is not a try
        // again of the one that was stopped
        if (!a.motion || a.moving !== b.moving) { run.stopHeard[seat] = null; return; }
        const again = a.motion.startedAt !== b.motion.startedAt && a.moving === b.moving;
        assert.ok(!again || !run.stopHeard[seat], seat + ': the ' + (b.moving || 'move') + ' tried again after ' + run.stopHeard[seat]);
      });
    },
  },
  {
    // a front backrest fold while that seat's exit drives, or is about to drive, fore-aft rearward (the module drives
    // the seat forward by itself, run.folds): no rearward fore-aft job of that move goes out more than FOLD_GRACE_MS
    // after the fold began, and the move ends as a stop: no Fault count (so no try again) and the sitting position kept. Not
    // asserted while the seat module was silent during the move (the move fails then, whatever moves the seat), nor
    // for the driver's move a profile change ends (it drops the sitting position on purpose).
    name: 'a fold during an exit always ends in a stop with the sitting position kept',
    step(run, input, before, r) {
      const now = run.h.t;
      SEATS.forEach((seat) => {
        const b = seatState(before, seat), a = seatState(r.state, seat);
        const hit = run.foldHit[seat];
        if (!b.motion || (hit && b.motion.startedAt !== hit.at)) { run.foldHit[seat] = null; return; }
        if (!hit) {
          const fold = run.folds.filter((f) => f.seat === seat && f.t <= now && now < f.end)[0];
          const x = b.moving === 'exit' && b.motion.phase === 'run' && b.motion.axes.SLV;
          if (fold && x && x.dir === P.MINUS && (x.st === 'run' || x.st === 'wait')) run.foldHit[seat] = { at: b.motion.startedAt, t: fold.t };
          return;
        }
        const lost = run.silent.some((w) => w[0] <= now && w[1] >= run.moveFrom[seat]);
        r.out.helper.forEach((line) => {
          const job = motorJobOf(line);
          if (!lost && job && job.seat === seat && job.axis === 'SLV' && job.dir === P.MINUS) {
            assert.ok(now - hit.t <= FOLD_GRACE_MS, seat + ': a rearward fore-aft job ' + (now - hit.t) + ' ms after a fold at ' + hit.t);
          }
        });
        if (a.motion && a.motion.startedAt === hit.at) return;
        run.foldHit[seat] = null;
        run.foldStops++;
        if (lost || (seat === 'driver' && b.profileDrop)) return;
        assert.ok(a.failures <= b.failures, seat + ': the exit met by a fold at ' + hit.t + ' counted as failed (' + a.failures + ')');
        assert.ok(a.sitting, seat + ': the exit met by a fold at ' + hit.t + ' ended without its sitting position (' + a.phase + ')');
      });
    },
  },
  {
    // the seat module moving a seat by itself, as heard in the raw lines since the last head-unit sleep or helper
    // start (the seat's own fore-aft byte of 0xb512 0x800a / 0x8007 changing, or its backrest's Check Control ID
    // 0117 / 0118 in 0xb51b 0x801c): a return of that seat (not a retry, nor the waiting rearward rest) starts only
    // with its backrest not heard folded and 2 s after the byte last changed and the fold last went away; no motor job
    // goes to a seat while its fold is heard; a return event waits at most 20 s for the module.
    name: 'a return waits for the seat module, a heard fold stops every move, and the wait ends within 20 s',
    step(run, input, before, r) {
      const now = run.h.t;
      if (run.wakes !== run.modWallShift || input.kind === 'helper') {
        // the last known profile number is kept across a wake (another one first heard after it is a change), not
        // across a helper start
        const kept = input.kind === 'helper' || !run.mod ? null : run.mod.driver.profile;
        run.modWallShift = run.wakes;
        run.mod = { driver: { pos: null, quietFrom: null, fold: false, profile: kept, profileAt: null },
          passenger: { pos: null, quietFrom: null, fold: false } };
      }
      const msg = input.kind === 'line' ? P.parseLine(input.line) : null;
      if (msg && msg.type === 'ev' && msg.key === P.EV.profile) {
        const v = P.bytes(msg.hex)[0];
        const m = run.mod.driver;
        if ([0, 1, 2, 3, 4, 5, 6, 10].indexOf(v) >= 0) {
          if (m.profile !== null && m.profile !== v) m.profileAt = now;
          m.profile = v;
        }
      }
      if (msg && msg.type === 'ev' && (msg.key === P.EV.interlock || msg.key === P.EV.interlockPS)) {
        const b = P.bytes(msg.hex);
        const m = run.mod[msg.key === P.EV.interlock ? 'driver' : 'passenger'];
        if (b.length >= 2) {
          if (m.pos !== null && m.pos !== b[1]) m.quietFrom = now;
          m.pos = b[1];
        }
      }
      if (msg && msg.type === 'ev' && msg.key === P.EV.checkControl) {
        const b = P.bytes(msg.hex);
        if (b.length >= 8) {
          const ids = [P.hexOf(b.slice(2, 4)), P.hexOf(b.slice(4, 6)), P.hexOf(b.slice(6, 8))];
          [['driver', '0117'], ['passenger', '0118']].forEach((x) => {
            const m = run.mod[x[0]];
            const now2 = ids.indexOf(x[1]) >= 0;
            if (m.fold && !now2) m.quietFrom = now;
            m.fold = now2;
          });
        }
      }
      SEATS.forEach((seat) => {
        const b = seatState(before, seat), a = seatState(r.state, seat);
        const m = run.mod[seat];
        // the exit on unbuckling, stopped by the driver's buckle, has ended: the changes heard since it began were its own
        if (seat === 'driver' && b.moving === 'exit' && before.exitBuckle && a.moving !== 'exit' &&
          m.quietFrom >= run.moveFrom[seat]) m.quietFrom = null;
        // and so were a finished return's
        if (seat === 'driver' && b.moving === 'return' && a.moving !== 'return' && r.out.log.some((l) => /^move done/.test(l)) &&
          m.quietFrom >= run.moveFrom[seat]) m.quietFrom = null;
        if (seat === 'driver' && r.out.log.some((l) => UNBUCKLED_EXIT.test(l))) {
          assert.ok(!m.fold, 'an exit on unbuckling with the backrest heard folded');
          assert.ok(m.quietFrom === null || now - m.quietFrom >= 2000, 'an exit on unbuckling ' + (now - m.quietFrom) +
            ' ms after the seat module last moved the seat by itself');
          assert.ok(m.profileAt === null || now - m.profileAt >= 2000, 'an exit on unbuckling ' + (now - m.profileAt) +
            ' ms after a driver profile change');
        }
        if (a.moving === 'return' && b.moving !== 'return' && !b.resume) {
          assert.ok(!m.fold, seat + ': a return started with its backrest heard folded');
          assert.ok(m.quietFrom === null || now - m.quietFrom >= 2000, seat + ': a return started ' + (now - m.quietFrom) +
            ' ms after the seat module last moved it by itself');
          if (r.out.log.some((l) => /the seat module has stopped moving the seat: return/.test(l))) run.moduleReturns++;
        }
        if (!b.moduleWait && a.moduleWait) run.moduleWaits++;
        if (a.moduleWait) assert.ok(now - a.moduleWait.since <= 20000, seat + ': a return event waited ' + (now - a.moduleWait.since) + ' ms');
        if (b.motion && !b.motion.aborted && a.motion && a.motion.aborted && m.fold) run.foldHeardStops++;
      });
      r.out.helper.forEach((line) => {
        const job = motorJobOf(line);
        if (job && job.dir !== 0) assert.ok(!run.mod[job.seat].fold, 'a ' + job.seat + ' motor job while its backrest is heard folded: ' + line);
      });
    },
  },
  {
    // no motor job to a seat's unit goes out while that seat's own switch signal is heard held, and none
    // after a press until a new move of that seat starts (a press ends the running move of that seat; the aborted
    // move sends no more jobs), and a press of one seat never aborts the other seat's running move. Heard held: the
    // car's 0xb512 0x8017 (driver) or 0x8015 (passenger) signal is held (a non-zero byte 0-3 or 9), since the last
    // message saying released and since the last head-unit sleep (every reading is stale after a wake). The script
    // picks a random seat and any switch value (bytes 0-3 01/02, byte 9 01/02 for either seat).
    name: 'no motor job for a seat while its seat switch signal is heard held, or after its press until a new move starts',
    step(run, input, before, r) {
      if (run.wakes !== run.seatWallShift) {
        run.seatWallShift = run.wakes;
        run.seatHeld = { driver: null, passenger: null };
        run.seatMemDR = null;
      }
      const msg = input.kind === 'line' ? P.parseLine(input.line) : null;
      const pressed = { driver: false, passenger: false };
      if (msg && msg.type === 'ev' && (msg.key === P.EV.seat || msg.key === P.EV.seatPS)) {
        const b = P.bytes(msg.hex);
        if (b.length >= 15) {
          const seat = msg.key === P.EV.seat ? 'driver' : 'passenger';
          const heldNow = b[0] !== 0 || b[1] !== 0 || b[2] !== 0 || b[3] !== 0 || b[9] !== 0;
          const released = b[4] === 0 && b[5] === 0 && b[6] === 0 && b[7] === 0 && b[8] === 0;
          const state = heldNow ? true : released ? false : null;
          let memPressed = false;
          if (seat === 'driver') {
            const mem = b[9] === 0 ? 0 : b[9] === 1 ? 1 : b[9] === 2 ? 2 : null;
            memPressed = (mem === 1 || mem === 2) && run.seatMemDR !== mem;
            run.seatMemDR = mem;
          }
          if ((state === true && run.seatHeld[seat] !== true) || memPressed) {
            run.seatPressed[seat] = true;
            run.seatPressAt[seat] = run.h.t;
            run.seatPresses++;
            pressed[seat] = true;
          }
          run.seatHeld[seat] = state;
        }
      }
      SEATS.forEach((seat) => {
        const held = run.seatHeld[seat] === true;
        const bs = seatState(before, seat), as = seatState(r.state, seat);
        // a new move: from none, or one that replaced the move that ended in the same step (the passenger's exit
        // started again by an unbuckling that came after the press, seed 1360 of the runs); a try again
        // of a failed move is not a new move
        const retry = r.out.log.some((l) => /failed \(\d+ in a row\): again/.test(l) && (seat === 'passenger') === /^passenger: /.test(l));
        const replaced = bs.motion && as.motion && bs.motion.startedAt !== as.motion.startedAt && !retry;
        if (!held && ((bs.motion === null && as.motion) || replaced)) run.seatPressed[seat] = false;
      });
      r.out.helper.forEach((line) => {
        const job = motorJobOf(line);
        if (!job || job.dir === 0) return;
        const held = run.seatHeld[job.seat] === true;
        const phase = seatState(r.state, job.seat).phase;
        assert.ok(!held, 'a ' + job.seat + ' motor job while its seat switch is heard held (' + phase + '): ' + line);
        assert.ok(!run.seatPressed[job.seat], 'a ' + job.seat + ' motor job after its seat switch press at ' +
          run.seatPressAt[job.seat] + ' before a new move starts (' + phase + '): ' + line);
      });
      SEATS.forEach((seat) => {
        if (!pressed[seat]) return;
        const other = seat === 'driver' ? 'passenger' : 'driver';
        const bo = seatState(before, other), ao = seatState(r.state, other);
        if (!bo.motion) return;
        assert.ok(ao.motion, other + ' seat move ended on ' + seat + '\'s seat switch press');
        assert.strictEqual(ao.motion.aborted, bo.motion.aborted, other + ' seat aborted by ' + seat + '\'s seat switch press');
        assert.strictEqual(ao.motion.startedAt, bo.motion.startedAt, other + ' seat restarted by ' + seat + '\'s seat switch press');
      });
    },
  },
  {
    // the state is never written while a move of either seat runs
    name: 'no write during a move',
    step(run, input, before, r) {
      assert.ok(r.out.persist === undefined || (!r.state.motion && !r.state.passenger.motion), 'a write while a seat moves');
    },
  },
  {
    // Every stop on purpose (a seat's move aborted: switch-on, door, rear buckle, passenger buckle/unbuckle, not
    // standing, Disabled, driver seat switch): that seat's motors we drive are off within one round trip, the coast
    // and some margin while the module answers; where it was silent, within its own 3 s stop.
    name: 'our motor is off within 1 s of any stop on purpose (4 s if the module was silent)',
    step(run, input, before, r) {
      const now = run.h.t;
      SEATS.forEach((seat) => {
        const b = seatState(before, seat), a = seatState(r.state, seat);
        if (a.motion && a.motion.aborted && (!b.motion || !b.motion.aborted)) {
          run.stopsOnPurpose.push({ seat: seat, t: now, off: false });
        }
      });
      run.stopsOnPurpose.forEach((s) => {
        const ours = run.h.car.motorsAt(now, s.seat).some((a) => !run.h.car.seats[s.seat].motor[a].manual);
        if (!ours) s.off = true;
        const silent = run.silent.some((w) => w[0] <= now && w[1] >= s.t - 1000);
        if (!s.off && now - s.t > (silent ? STOP_SILENT_MS : STOP_MS)) {
          assert.fail(s.seat + ': our motor still runs ' + (now - s.t) + ' ms after the stop on purpose at ' + s.t);
        }
      });
    },
  },
  {
    // The sitting position remembered across trips changes only when a return finishes, and is the true sitting
    // position that return was going to, with where the seat really stopped (a memory 1 press drops the driver's,
    // checked by its own invariant below)
    name: 'the sitting memory is set only by a finished return',
    step(run, input, before, r) {
      SEATS.forEach((seat) => {
        const b = seatState(before, seat), a = seatState(r.state, seat);
        if (JSON.stringify(a.returned) === JSON.stringify(b.returned)) return;
        if (a.returned === null) return;
        assert.strictEqual(b.phase, 'returning', seat + ': sitting memory changed outside a return: ' + b.phase);
        assert.ok(b.sitting, seat + ': a sitting position to remember');
        assert.ok(a.returned && a.returned.sitting && a.returned.pos, seat + ': both remembered positions');
        assert.deepStrictEqual(a.returned.sitting, b.sitting, seat + ': remembered a different sitting position');
        assert.deepStrictEqual(Object.keys(a.returned.pos).sort(), Object.keys(b.sitting).sort(),
          seat + ': the stopped position covers the sitting axes');
        assert.strictEqual(a.phase, 'idle', seat + ': set by a return that finished');
        assert.strictEqual(a.sitting, null, seat + ': set as the sitting position is used up');
      });
    },
  },
  {
    // memory 1 held drops the driver's remembered sitting position; during an exit it waits until that
    // exit ends so the exit's own sitting position still uses it
    name: 'memory 1 drops the remembered sitting position (at once, or at the end of an exit)',
    step(run, input, before, r) {
      const bd = seatState(before, 'driver'), ad = seatState(r.state, 'driver');
      const msg = input.kind === 'line' ? P.parseLine(input.line) : null;
      const b = msg && msg.type === 'ev' && msg.key === P.EV.seat ? P.bytes(msg.hex) : null;
      const mem1 = !!(b && b.length >= 15 && b[9] === 0x01);
      if (mem1) {
        if (bd.motion && bd.moving === 'exit' && !bd.sitting) run.memDropPending = true;
        else assert.strictEqual(ad.returned, null, 'the remembered sitting position was not dropped on memory 1');
      }
      if (run.memDropPending && bd.motion && bd.moving === 'exit' && !ad.motion) {
        assert.strictEqual(ad.returned, null, 'the remembered sitting position was not dropped after the exit');
        run.memDropPending = false;
      }
    },
  },
  {
    // no motor job goes to 0x6E with the passenger off, or without a heard unbuckling (exit) or new
    // buckle (return) since that passenger move started; a belt first heard or going unknown is no edge.
    name: 'the passenger moves only after its own heard unbuckling (exit) or new buckle (return), never with it off',
    step(run, input, before, r) {
      if (run.wakes !== run.psWallShift) {
        run.psWallShift = run.wakes;
        run.psPrevBelt = null;
        run.psUnbuckle = false;
        run.psBuckle = false;
      }
      if (input.kind === 'helper') {
        run.psPrevBelt = null;
        run.psUnbuckle = false;
        run.psBuckle = false;
      }
      if (input.kind === 'line') {
        const msg = P.parseLine(input.line);
        if (msg && msg.type === 'ev' && msg.key === P.EV.belt) {
          const b = P.bytes(msg.hex);
          const ok = b.length >= 7 && crc3530(b) === b[0] && (b[1] & 15) !== 15;
          const cur = ok ? b[3] & 3 : null;
          if (run.psPrevBelt === 1 && cur === 0) { run.psUnbuckle = true; run.psBuckle = false; }
          // an unbuckling heard as 0 while a return runs (or its rest waits), also from
          // unknown, is an unbuckling during the return
          if (cur === 0 && (before.passenger.phase === 'returning' || (before.passenger.phase === 'out' && before.passenger.resume))) {
            run.psUnbuckle = true;
            run.psBuckle = false;
          }
          if (run.psPrevBelt === 0 && cur === 1) { run.psBuckle = true; run.psUnbuckle = false; }
          if (run.psPrevBelt !== cur && cur !== 0 && cur !== 1) run.psUnknownBelts++;
          if (run.psPrevBelt !== cur && before.passenger.motion && before.passenger.motion.aborted) run.quickStoppingBelts++;
          run.psPrevBelt = cur;
        }
      }
      const bp = seatState(before, 'passenger'), ap = seatState(r.state, 'passenger');
      // a return waiting for the seat module began with a heard buckle; when the wait ends the belt is judged as
      // heard then (exactly 1), whatever it did in between
      if (!bp.moduleWait && ap.moduleWait) run.psWaitBuckle = run.psBuckle;
      if (bp.phase !== ap.phase && MOVING.indexOf(ap.phase) >= 0) {
        if (ap.phase === 'exiting') {
          assert.ok(run.psUnbuckle, 'passenger exit without a heard unbuckling since its last move');
          run.psUnbuckle = false;
          run.psBuckle = false;
          run.psExits++;
        } else if (ap.phase === 'returning') {
          const afterWait = !!bp.moduleWait && run.psWaitBuckle === true && r.state.car.beltPS === 1;
          assert.ok(run.psBuckle || afterWait, 'passenger return without a new heard buckle since its last move');
          run.psBuckle = false;
          run.psUnbuckle = false;
          run.psReturns++;
        }
      }
      // coverage
      if (!before.passenger.pendingExit && r.state.passenger.pendingExit) run.waitingExits++;
      if (before.car.beltPS === 0 && r.state.car.beltPS === 1 && bp.phase === 'exiting') run.buckleDuringExit++;
      if (before.car.beltPS === 1 && r.state.car.beltPS === 0 && bp.phase === 'returning') run.unbuckleDuringReturn++;
      r.out.helper.forEach((line) => {
        const job = motorJobOf(line);
        if (!job || job.seat !== 'passenger' || job.dir === 0) return;
        const sec = r.state.settings && r.state.settings.passenger;
        assert.ok(sec && sec.enabled === true, 'a motor job to 0x6E with the passenger off: ' + line);
        assert.ok(MOVING.indexOf(ap.phase) >= 0, 'a passenger motor job while it is not moving: ' + line);
      });
    },
  },
  {
    // the belt is checked when a move would start, from what was last heard:
    // a passenger exit only with exactly 0, a passenger return (including the rearward rest of a return waiting
    // for the next standstill) only with exactly 1; unknown values (a bad CRC or 3) start neither. A retry is a
    // new start too (new startedAt).
    name: 'a passenger move starts only when its belt was last heard as exactly 0 (exit) or 1 (return)',
    step(run, input, before, r) {
      const b = seatState(before, 'passenger'), a = seatState(r.state, 'passenger');
      const started = !!a.motion && (!b.motion || a.motion.startedAt !== b.motion.startedAt);
      if (!started) return;
      if (a.moving === 'exit') {
        assert.strictEqual(r.state.car.beltPS, 0, 'a passenger exit started with the belt last heard as ' +
          JSON.stringify(r.state.car.beltPS) + ' (was ' + r.state.passenger.phase + ')');
      } else if (a.moving === 'return') {
        assert.strictEqual(r.state.car.beltPS, 1, 'a passenger return started with the belt last heard as ' +
          JSON.stringify(r.state.car.beltPS) + (b.resume ? ' (waiting rest)' : ''));
      }
    },
  },
  {
    // one request in the shared gateway at a time: never a different request over both seats while one is
    // unanswered (a resend of the same request is the link's retry after a lost answer)
    name: 'at most one gateway request is unanswered over both seats',
    step(run, input, before, r) {
      if (input.kind === 'helper') run.gwOutstanding = null;
      if (input.kind === 'line') {
        const msg = P.parseLine(input.line);
        if (msg && msg.type === 'ev' && msg.key === P.EV.gateway) run.gwOutstanding = null;
      }
      r.out.helper.forEach((line) => {
        const w = String(line).split(/\s+/);
        if (w[0] !== 'call' || w.slice(2, 6).join(' ') !== P.GATEWAY_CALL) return;
        if (run.gwOutstanding && run.gwOutstanding !== w[6]) {
          // exceptions: a STOP goes out after waiting for the answer in flight (500 ms bound), and a request that
          // timed out (3 s) is finished by the link before the next one goes out
          const job = motorJobOf(line);
          const waited = run.h.t - run.gwOutstandingAt;
          const sameSeatStop = job && job.dir === 0 && run.gwOutstanding.slice(0, 4) === w[6].slice(0, 4);
          const supersedingStop = job && job.dir === 0 && waited >= 500;
          const timedOut = waited >= 3000;
          assert.ok(sameSeatStop || supersedingStop || timedOut, 'a gateway request was sent while another is unanswered: ' +
            w[6] + ' beside ' + run.gwOutstanding);
        }
        if (!run.gwOutstanding || run.gwOutstanding !== w[6]) run.gwOutstandingAt = run.h.t;
        run.gwOutstanding = w[6];
      });
    },
  },
  {
    // one seat's fault or a per-seat stop never ends or restarts the other seat's running move
    name: 'one seat\'s fault or stop never ends the other seat\'s move',
    step(run, input, before, r) {
      SEATS.forEach((seat) => {
        const other = seat === 'driver' ? 'passenger' : 'driver';
        const b = seatState(before, seat), a = seatState(r.state, seat);
        const bo = seatState(before, other), ao = seatState(r.state, other);
        if (b.motion && bo.motion && a.phase === 'fault' && ao.motion) {
          assert.strictEqual(ao.motion.startedAt, bo.motion.startedAt, other + ' seat restarted on ' + seat + ' fault');
          assert.strictEqual(ao.motion.aborted, bo.motion.aborted, other + ' seat aborted on ' + seat + ' fault');
        }
        // a per-seat abort of one while the other keeps running must leave the other's motion untouched
        if (b.motion && bo.motion && !b.motion.aborted && a.motion && a.motion.aborted &&
          ao.motion && !bo.motion.aborted) {
          const ownStop = stopEvent(run, input, before, seat);
          const otherStop = stopEvent(run, input, before, other);
          if (input.kind !== 'line' || !ownStop) return;          // a global stop (master, Comfort, helper, ...)
          if (ao.motion.aborted && otherStop) return;             // the same event also legitimately stops the other
          assert.ok(!ao.motion.aborted, other + ' seat was aborted by ' + seat + '\'s stop');
          assert.strictEqual(ao.motion.startedAt, bo.motion.startedAt, other + ' seat restarted on ' + seat + '\'s stop');
        }
      });
    },
  },
  {
    // the driver's return waits for the door only after a return event with the door not shut; a
    // return that starts on a door line (no other return event in it) comes from that remembered trigger, with the
    // driver buckled or the car on (as the car really is); a switch-off, a wake, the
    // driver's seat switch or memory button held, Disabled or leaving Out forget it.
    name: 'the driver\'s return waits for the door only after a return event with the door open',
    step(run, input, before, r) {
      const b = before, a = r.state;
      const msg = input.kind === 'line' ? P.parseLine(input.line) : null;
      const key = msg && msg.type === 'ev' ? msg.key : null;
      const bytes = key ? P.bytes(msg.hex) : [];
      const on = (c) => c === READY || c === DRIVING;
      if (!b.doorWait && a.doorWait) {
        run.doorWaits++;
        assert.notStrictEqual(a.car.doorDR, 'shut', 'remembered a return event with the door heard shut');
      }
      if (b.phase === 'out' && a.phase === 'returning' && key === P.EV.door && !b.resume) {
        assert.ok(b.doorWait, 'a return started at the door with no trigger remembered');
        const c = run.h.car.c;
        assert.ok(c.beltDR === 1 || on(c.cond), 'a return at the door with the driver unbuckled and the car off');
        run.doorReturns++;
      }
      let forget = null;
      if (key === P.EV.cond && bytes.length >= 6 && on(b.car.cond) && (bytes[5] === ENDING || bytes[5] === RESIDING)) forget = 'a switch-off';
      if (key === P.EV.seat && bytes.length >= 15 && (bytes[0] || bytes[1] || bytes[2] || bytes[3] || bytes[9])) forget = 'the seat switch';
      if (r.out.log.some((l) => /^woke from a sleep/.test(l))) forget = 'a wake';
      if (a.phase !== 'out') forget = 'phase ' + a.phase;
      if (key === P.EV.belt && b.car.beltDR === 1 && a.car.beltDR === 0) forget = 'the driver unbuckling';
      if (forget) assert.ok(!a.doorWait, 'the door trigger survived ' + forget);
    },
  },
  {
    // a driver's buckle through unknown belt values counts only with the belt heard 0 (with only
    // unknown values since: 3, a bad CRC) within 30 s before the 1, since the last wake; checked against the raw lines
    name: 'a buckle through unknown belt values only within 30 s of a 0',
    step(run, input, before, r) {
      const now = run.h.t;
      if (r.out.log.some((l) => /^woke from a sleep/.test(l))) run.zeroAt = null;
      const msg = input.kind === 'line' ? P.parseLine(input.line) : null;
      // a buckle during the exit on unbuckling is judged where it is heard; its return is logged once that exit has ended
      const heldNow = !!r.state.exitBuckle && r.state.exitBuckle.late && !before.exitBuckle;
      const late = heldNow || (!before.exitBuckle &&
        r.out.log.some((l) => /driver buckled \(through unknown belt values\)/.test(l)));
      if (!msg || msg.type !== 'ev' || msg.key !== P.EV.belt) {
        assert.ok(!late, 'a buckle through unknown on a line that is no belts message');
        return;
      }
      const b = P.bytes(msg.hex);
      const ok = b.length >= 7 && crc3530(b) === b[0] && (b[1] & 15) !== 15;
      const v = ok ? b[2] & 3 : null;
      const zeroAt = run.zeroAt;
      if (late) {
        assert.ok(v === 1 && zeroAt !== null && now - zeroAt <= 30000, 'a buckle through unknown with the last 0 at ' +
          zeroAt + ' (now ' + now + ')');
        run.lateBuckles++;
      }
      if (v === 0) run.zeroAt = now;
      else if (v !== null && v !== 3) run.zeroAt = null;
    },
  },
  {
    // the published detail 'buckle again' on status 'out' is shown exactly while that seat's
    // conditions all hold: Out with no other detail (not off/master-off/comfort/fault, no door wait, rear-passenger
    // block, waiting rearward rest, return event waiting for the seat module or the driver's out position check), its
    // own belt heard as exactly 1, its own
    // door heard shut, standing; the driver's also with the car on (a remote start does not hide it), the
    // passenger's with no car-on condition.
    name: 'buckle again exactly when its conditions hold',
    step(run, input, before, r) {
      const car = r.state.car;
      const now = input.mono;
      const standing = signals.standing(car, now, r.state.automatic);
      SEATS.forEach((seat) => {
        const d = seatState(r.state, seat);
        const st = seat === 'driver' ? r.out.status : r.out.passengerStatus;
        const belt = seat === 'driver' ? car.beltDR : car.beltPS;
        const door = seat === 'driver' ? car.doorDR : car.doorPS;
        const carOn = seat === 'driver' ? (car.cond === READY || car.cond === DRIVING) : true;
        const checking = seat === 'driver' && !!r.state.outCheck;   // plain Out until the out position read answers
        const expected = st.status === 'out' && d.phase === 'out' && !d.doorWait && !d.moduleWait && !d.blocked &&
          !d.resume && !checking && belt === 1 && door === 'shut' && carOn && standing;
        assert.strictEqual(st.detail === 'buckle again', expected, seat + ' at ' + now + ': status ' + st.status +
          (st.detail ? ': ' + st.detail : '') + ', phase ' + d.phase + ', belt ' + belt + ', door ' + door +
          ', cond ' + car.cond + ', remote ' + car.remoteStart + ', standing ' + standing + ', automatic ' +
          r.state.automatic + ', doorWait ' + d.doorWait + ', blocked ' + JSON.stringify(d.blocked) + ', resume ' + d.resume +
          (seat === 'driver' ? ', outCheck ' + JSON.stringify(r.state.outCheck) : ''));
        if (st.detail === 'buckle again') {
          if (seat === 'driver') run.buckleAgainDR++;
          else run.buckleAgainPS++;
        }
      });
    },
  },
  {
    // a known driver profile number (0-6, 10) heard while the driver's seat is Out, other than the known one heard
    // when its exit started, drops the sitting position: the driver's seat leaves Out, and no motor job goes to it
    // until a new exit starts (STOPs only). 14, 15 and any other number change nothing, nor does a change when the
    // exit started with no known number. Heard: the last 0x100b 0x8004 message since the last head-unit sleep or
    // helper start; checked against the raw lines.
    name: 'a profile change while Out means no return move for the driver\'s seat',
    step(run, input, before, r) {
      if (run.wakes !== run.profileWallShift || input.kind === 'helper') {
        run.profileWallShift = run.wakes;
        run.profileHeard = null;
      }
      const b = seatState(before, 'driver'), a = seatState(r.state, 'driver');
      const exitStarted = (b.phase !== 'exiting' && a.phase === 'exiting') ||
        r.out.log.some((l) => /^switched off while standing: exit$/.test(l) || UNBUCKLED_EXIT.test(l));
      if (exitStarted) {
        run.profileBlocked = false;
        run.exitProfile = signals.knownProfile(run.profileHeard) ? run.profileHeard : null;
      }
      const msg = input.kind === 'line' ? P.parseLine(input.line) : null;
      if (msg && msg.type === 'ev' && msg.key === P.EV.profile) {
        const bytes = P.bytes(msg.hex);
        if (bytes.length >= 1) {
          const v = bytes[0];
          if (b.phase === 'out' && !b.motion && run.exitProfile !== null && signals.knownProfile(v) && v !== run.exitProfile) {
            run.profileBlocked = true;
            run.profileDrops++;
            assert.notStrictEqual(a.phase, 'out', 'still Out after the driver profile changed ' + run.exitProfile + ' -> ' + v);
          } else if (b.phase === 'out' && !signals.knownProfile(v)) run.unknownProfilesOut++;
          run.profileHeard = v;
        }
      }
      if (!run.profileBlocked) return;
      assert.ok(b.phase === 'returning' || a.phase !== 'returning', 'a driver return started after the profile change while Out');
      r.out.helper.forEach((line) => {
        const job = motorJobOf(line);
        if (job && job.seat === 'driver') assert.strictEqual(job.dir, 0, 'a driver motor job after the profile change while Out: ' + line);
      });
    },
  },
  {
    // the driver's Out that comes back after easy exit was off (Disabled -> Out) is checked against the seat's
    // position first: the seat may not enter Returning (or start a return move) until a step logs that Out kept
    name: 'the driver\'s restored Out never returns before the out position check kept it',
    step(run, input, before, r) {
      const b = seatState(before, 'driver'), a = seatState(r.state, 'driver');
      if (b.phase === 'disabled' && a.phase === 'out') {
        run.outCheckNeeded = true;
        run.outCheckAt = run.h.t;
      }
      if (r.out.log.indexOf('the seat is still at its out position: Out kept') >= 0) {
        // kept only with the simulated seat really there: 10 counts, plus what it may have moved since the read
        const seat = run.h.car.seatAt(run.h.t);
        Object.keys(a.out || {}).forEach((x) => {
          assert.ok(Math.abs(seat[x] - a.out[x]) <= 25, 'Out kept at ' + run.h.t + ' ms with ' + x + ' at ' + seat[x] +
            ', out ' + a.out[x]);
        });
        run.outCheckNeeded = false;
      }
      if (run.outCheckNeeded && (a.phase === 'returning' || a.moving === 'return')) {
        assert.fail('driver return started at ' + run.h.t + ' ms before the out position check kept Out (Out restored ' +
          'at ' + run.outCheckAt + ' ms, phase ' + b.phase + ' -> ' + a.phase + ')');
      }
      if (a.phase !== 'out' && a.phase !== 'returning') {
        run.outCheckNeeded = false;
        run.outCheckAt = null;
      }
    },
  },
  {
    // only a sleep (the boot clock jumping) is a wake; a step of the wall clock alone (the car setting it, at any
    // time, also right after a wake) keeps every reading. A switch-off parked in P (stepOff: speed 0, P, a step,
    // then the switch-off, nothing else in between) is never "not standing" while the car stands, if the core had
    // heard the speed when the clock stepped
    name: 'a step of the wall clock alone never makes the readings stale',
    step(run, input, before, r) {
      const woke = r.out.log.some((l) => /^woke from a sleep of/.test(l));
      assert.strictEqual(woke, run.slept, run.slept ? 'a sleep with no wake logged' :
        'a wake logged with no sleep (the wall clock ' + (run.stepped ? 'stepped' : 'unchanged') + ')');
      if (run.slept) run.lastWake = run.h.t;
      if (run.stepped && !run.slept) {
        run.steps++;
        if (run.lastWake !== undefined && run.h.t - run.lastWake <= 10000) run.stepsNearWake++;
      }
      const t = run.h.t;
      const off = run.stepOffs.filter((o) => o.heard && t >= o.at && t <= o.at + 300)[0];
      if (off !== undefined && r.out.log.some((l) => /^switched off, not standing/.test(l))) {
        assert.ok(!run.truth().standing, 'a switch-off parked in P after a step of the wall clock was not standing: ' +
          JSON.stringify(r.state.car));
      }
      const b = seatState(before, 'driver'), a = seatState(r.state, 'driver');
      if (b.phase !== 'exiting' && a.phase === 'exiting' && run.stepOffs.some((o) => t >= o.at && t <= o.at + 1500)) {
        run.stepExits++;
      }
    },
  },
];
const REAR_GRACE_MS = 500;
const STOP_MS = 1000;
const STOP_SILENT_MS = 4000;
const DISABLED_GRACE_MS = 500;
// From a fold's first forward count to our last rearward job: the forward drive must pass the position check's
// switchCounts and be read (a read after each job, both seats sharing the gateway).
const FOLD_GRACE_MS = 1500;

function crc3530(b) {
  let c = 0;
  for (let i = 1; i < b.length; i++) { c ^= b[i]; for (let k = 0; k < 8; k++) c = ((c << 1) & 255) ^ ((c & 128) ? 0x1d : 0); }
  return c ^ 0x21;
}

// What a car line says that stops the running move of one seat on purpose (before: the core's state as the line
// arrives), or null.
function stopEvent(run, input, before, seat) {
  const msg = input.kind === 'line' ? P.parseLine(input.line) : null;
  if (!msg || msg.type !== 'ev') return null;
  const b = P.bytes(msg.hex);
  const bs = seatState(before, seat);
  if ((seat === 'driver' ? msg.key === P.EV.seat : msg.key === P.EV.seatPS) && b.length >= 15 &&
    (b[0] !== 0 || b[1] !== 0 || b[2] !== 0 || b[3] !== 0 || b[9] !== 0)) return 'the seat switch signal';
  const on = (c) => c === READY || c === DRIVING;
  if (bs.phase === 'exiting') {
    if (msg.key === P.EV.cond && b.length >= 6 && on(b[5]) && before.car.cond !== null && !on(before.car.cond)) return 'a switch-on';
    if (msg.key === P.EV.belt && run.rearBlock[seat] && b.length >= 7) {
      const rear = seat === 'driver' ? (b[4] & 3) : (b[5] & 3);
      const prev = seat === 'driver' ? before.car.beltRL : before.car.beltRR;
      if (rear === 1 && prev !== 1) return seat === 'driver' ? 'a rear-left buckle' : 'a rear-right buckle';
    }
    if (seat === 'passenger' && msg.key === P.EV.belt && b.length >= 7 && (b[3] & 3) === 1 && before.car.beltPS !== 1) {
      return 'the passenger buckling';
    }
    if (seat === 'driver' && before.exitOnUnbuckling && msg.key === P.EV.belt && b.length >= 7 && (b[2] & 3) === 1 &&
      before.car.beltDR === 0) return 'the driver buckling';
  }
  if (bs.phase === 'returning' && msg.key === P.EV.door && b.length >= 3) {
    const open = seat === 'driver' ? b[2] === 1 : b[3] === 1;
    const prevOpen = seat === 'driver' ? before.car.doorDR === 'open' : before.car.doorPS === 'open';
    if (open && !prevOpen) return 'the door opening';
  }
  return null;
}

// A helper line carrying a motor job to a seat module -> { seat, axis, dir } (dir 0: STOP), or null.
function motorJobOf(line) {
  const w = String(line).split(/\s+/);
  if (w[0] !== 'call' || w.slice(2, 6).join(' ') !== P.GATEWAY_CALL) return null;
  const b = P.bytes(w[6]);
  if (b[2] !== 0x2e || b[10] !== 0xd7 || b[11] !== 0x08) return null;
  const seat = b[1] === P.DRIVER_SEAT ? 'driver' : b[1] === P.PASSENGER_SEAT ? 'passenger' : null;
  if (!seat) return null;
  return { seat: seat, axis: P.AXES[b[12]], dir: b[13] };
}

// One run's car and script.

// A seat's front backrest folded at t: its Check Control ID at once (the simulated car sends it only while the car
// is on), the module's forward drive 1.2 s later (~360 counts, ~8 s; recorded in folds), raised `back` ms after
// that drive ended (the ID gone) and the drive back exactly 0.6 s after the raise, so that the module's first
// position event comes 2.2 s after the fold and 1.6 s after the raise, as on the car (visit 2). onRaise(raisedAt) is
// called when the raise is scheduled.
function foldAt(h, t, seat, back, folds, onRaise) {
  const field = seat === 'passenger' ? 'foldPS' : 'foldDR';
  const fold = (v) => { const p = {}; p[field] = v; return p; };
  h.at(t, (hh) => hh.car.set(fold(true), hh.t));
  h.at(t + 1200, (hh) => {
    const from = hh.car.seatAt(hh.t, seat).SLV;
    const end = hh.car.driveTo('SLV', from + 360, hh.t, seat);
    folds.push({ seat: seat, t: hh.t, end: end });
    const raisedAt = Math.ceil(end) + back;
    hh.at(raisedAt, (h2) => h2.car.set(fold(false), h2.t));
    hh.at(raisedAt + 600, (h2) => h2.car.driveTo('SLV', from, h2.t, seat));
    if (onRaise) onRaise(raisedAt);
  });
}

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
  const clockStepMs = () => Math.round(between(1001, 10000)) * pick([1, -1]);   // the car steps the wall clock 1-10 s
  const auto = rand() < 0.75;
  // an automatic is known (saved), or starts in P so its first gear is P; a manual may have a stale "automatic" on
  // disk (safe: it then never counts as standing)
  const saved = auto ? rand() < 0.5 : rand() < 0.1;
  const car = { cond: pick([DRIVING, DRIVING, READY, RESIDING, STANDBY]), gear: auto && !saved ? GEAR.P : pick([GEAR.P, GEAR.D]),
    speedKmh: pick([0, 0, 0, 12]), brake: pick([0, 1]), beltDR: pick([0, 1]), beltPS: pick([0, 1, 1, 1]),
    beltRL: 0, beltRR: pick([0, 0, 1]), occPS: pick([3, 3, 3, 3, 0, 4, 7]),
    doorDR: pick([0, 0, 1]), doorPS: pick([0, 0, 1]), remoteStart: rand() < 0.1 };
  if (!auto) car.gear = GEAR.N;
  // the exit position: each seat Automatic at a level, or Fixed to a position around the start
  const driverExit = rand() < 0.5 ? { exitMode: 'automatic', moveBack: pick(['little', 'medium', 'max']) }
    : { exitMode: 'fixed', exitPosition: fixedPosition(rand() < 0.5, between) };
  const passengerExit = { enabled: rand() < 0.65,
    exitMode: rand() < 0.5 ? 'automatic' : 'fixed', moveBack: pick(['little', 'medium', 'max']),
    saveAllAxes: false, exitPosition: rand() < 0.5 ? fixedPosition(rand() < 0.5, between) : null };
  if (passengerExit.exitMode === 'fixed' && !passengerExit.exitPosition) passengerExit.exitPosition = fixedPosition(false, between);
  // each seat's rear passenger block: on (the default, unset) in most runs, off in some
  if (rand() < 0.2) driverExit.rearBlock = false;
  if (rand() < 0.2) passengerExit.rearBlock = false;
  // each seat's "Return even if the seat was moved": on (the default, unset) in most runs, off in some
  if (rand() < 0.3) driverExit.returnIfMoved = false;
  if (rand() < 0.3) passengerExit.returnIfMoved = false;
  const exit = Object.assign({}, driverExit, { passenger: passengerExit });
  car.beltRL = rand() < 0.15 ? 1 : 0;
  // the active driver profile number: heard from the start in most runs, unheard (null) until a change in some
  car.profile = rand() < 0.7 ? pick([0, 1, 2, 10, 14]) : null;
  // in half the runs the car does not send the remote-start value again at a wake unless it changed (visit 8)
  const noWakeResend = rand() < 0.5 ? ['remote'] : [];
  const h = new Harness({ core: saved ? { saved: { automatic: true } } : undefined, settings: exit,
    car: { car: car, quiet: auto ? [] : ['gear'], noWakeResend: noWakeResend } });

  const script = [];
  const silent = [];   // when the seat module doesn't answer: [from, to]
  const folds = [];    // a front backrest fold's forward drive: { seat, t, end }
  const quiet = { gear: false, speed: false };
  const stepOffs = [];   // the switch-offs of stepOff
  let t = 0;
  const count = 20 + Math.floor(rand() * 25);
  for (let i = 0; i < count; i++) {
    t += Math.round(between(50, 3000));
    const at = t;
    const kind = pick(['switchOff', 'switchOff', 'switchOn', 'switchOn', 'park', 'park', 'gear', 'speed', 'speed',
      'brake', 'belt', 'belt', 'psBelt', 'psBelt', 'psBelt', 'psBelt', 'psBelt', 'psBeltBurst', 'psBeltBurst', 'occPS',
      'door', 'door', 'doorPS', 'psSetting', 'psSetting',
      'remote', 'standby', 'quiet', 'sleep', 'wakeOff', 'clockStep', 'wakeStep', 'stepOff', 'stepOff', 'settings', 'rear', 'rearRR', 'offRear',
      'rearMemory', 'rearRRMemory', 'seatSwitch', 'seatSignal', 'seatSignal', 'psSeatSwitch', 'fold', 'foldExit', 'foldExit',
      'foldReturn', 'foldReturn', 'failing', 'rearReturn', 'master', 'comfort',
      'failStop', 'failStop', 'doorIn', 'doorIn', 'beltGap', 'beltGap', 'profile', 'profile', 'profileRecall', 'profileRecall',
      'getOut', 'getOut']);
    let ev = null;
    if (kind === 'switchOff') ev = [[0, { cond: ENDING }], [240, { cond: RESIDING }]];
    else if (kind === 'switchOn') ev = [[0, { cond: READY }], [Math.round(between(100, 800)), { cond: DRIVING }]];
    else if (kind === 'standby') ev = [[0, { cond: STANDBY }]];
    else if (kind === 'park' && !quiet.speed && !quiet.gear) ev = [[0, { speedKmh: 0 }], [300, auto ? { gear: GEAR.P } : { brake: 1 }]];
    else if (kind === 'gear' && auto && !quiet.gear) ev = [[0, { gear: pick([GEAR.P, GEAR.R, GEAR.N, GEAR.D, GEAR.D + 1]) }]];
    else if (kind === 'speed' && !quiet.speed) ev = [[0, { speedKmh: pick([0, 0, 0.02, between(0.02, 0.49), between(0.5, 1.8), between(5, 60)]) }]];
    else if (kind === 'brake') ev = [[0, { brake: pick([0, 1, 2, 4]) }]];
    else if (kind === 'belt') ev = [[0, { beltDR: pick([0, 1]) }]];
    else if (kind === 'psBelt') ev = [[0, { beltPS: pick([0, 1, 1, 0, 3]) }]];
    else if (kind === 'psBeltBurst') {
      // quick belt changes, also while a stopped move is still ending, with unknown values in between
      const seq = pick([[0, 1, 0, 3, 1], [1, 0, 1, 0, 0], [0, 3, 1, 0, 1], [1, 3, 0, 1, 0], [0, 1, 0, 1, 3]]);
      const gap = Math.round(between(70, 190));
      ev = seq.map((v, i) => [i * gap, { beltPS: v }]);
      t += seq.length * gap;
    }
    else if (kind === 'occPS') ev = [[0, { occPS: pick([0, 3, 3, 3, 4, 7]) }]];
    else if (kind === 'offRear') {
      // someone gets in behind the driver as the seat goes out
      ev = [[0, { cond: ENDING }], [240, { cond: RESIDING }], [Math.round(between(300, 4000)), { beltRL: 1 }],
        [Math.round(between(5000, 8000)), { beltRL: 0 }]];
    } else if (kind === 'rearReturn') {
      // the seat moved forward while out, the driver buckles in, and someone behind them buckles in before or
      // during the (rearward) return, and out again later
      const ms = Math.round(between(1000, 4000));
      script.push({ t: at, what: 'seat switch SLV + ' + ms + ' ms' });
      h.at(at, (hh) => hh.car.seatSwitch('SLV', P.PLUS, hh.t, ms));
      const buckle = ms + 1500;
      ev = [[ms + 200, { beltDR: 0 }], [buckle, { beltDR: 1 }], [buckle + Math.round(between(-1000, 3000)), { beltRL: 1 }],
        [buckle + Math.round(between(5000, 12000)), { beltRL: 0 }]];
      t += buckle;
    } else if (kind === 'rear') ev = [[0, { beltRL: pick([0, 0, 1]) }]];
    else if (kind === 'rearRR') ev = [[0, { beltRR: pick([0, 0, 1]) }]];
    else if (kind === 'rearMemory' || kind === 'rearRRMemory') {
      // a rear belt buckled behind a seat during the drive, unbuckled before the switch-off (sometimes
      // buckled again after it, which the next switch-on still clears)
      const field = kind === 'rearRRMemory' ? 'beltRR' : 'beltRL';
      const offAt = Math.round(between(1500, 4500));
      const a = {}; a[field] = 1; const b2 = {}; b2[field] = 0; const c2 = {}; c2[field] = pick([0, 1]);
      ev = [[0, a], [Math.round(between(300, offAt - 500)), b2],
        [offAt, { cond: ENDING }], [offAt + 240, { cond: RESIDING }], [offAt + 280, c2]];
      t += offAt + 280;
    }
    else if (kind === 'getOut') {
      // parked with the car on or a remote start running, the driver unbuckles and opens the door, in either order;
      // sometimes the door shuts or the driver buckles again within 1 s, sometimes later
      if (quiet.speed || quiet.gear) continue;
      const both = pick([[{ beltDR: 0 }, { doorDR: 1 }], [{ doorDR: 1 }, { beltDR: 0 }]]);
      const from = 300 + Math.round(between(100, 2000));
      ev = [[0, Object.assign({ speedKmh: 0, beltDR: 1, doorDR: 0 }, pick([{ cond: DRIVING }, { cond: DRIVING }, { cond: STANDBY, remoteStart: true }]))],
        [300, auto ? { gear: GEAR.P } : { brake: 1 }], [from - 50, both[0]], [from, both[1]]];
      const then = pick(['short', 'door', 'buckle', 'stay', 'stay']);
      if (then === 'short') ev.push([from + Math.round(between(100, 990)), pick([{ doorDR: 0 }, { beltDR: 1 }])]);
      else if (then !== 'stay') ev.push([from + Math.round(between(1000, 5000)), { doorDR: 0 }]);
      if (then === 'buckle') ev.push([from + Math.round(between(1100, 6500)), { beltDR: 1 }]);
      if (rand() < 0.4) {
        // the driver profile changes about then, and the car mostly moves the seat to that profile's position
        const changeAt = from + Math.round(between(-1500, 1500));
        ev.push([changeAt, { profile: pick([0, 1, 2, 3]) }]);
        const off = Math.round(pick([-1, 1]) * between(50, 300));
        if (rand() < 0.8) {
          const moveAt = at + changeAt + Math.round(between(150, 1200));
          script.push({ t: moveAt, what: 'driver profile recall: seat SLV ' + off + ' counts by itself' });
          h.at(moveAt, (hh) => {
            const slv = hh.car.seatAt(hh.t).SLV;
            hh.car.driveTo('SLV', slv + off < 28000 || slv + off > 38000 ? slv - off : slv + off, hh.t);
          });
        }
      }
      t += from + 6500;
    }
    else if (kind === 'doorIn') {
      // the driver buckles or switches on with the door still open, and shuts it later (sometimes
      // after unbuckling again)
      const what = pick([{ beltDR: 1 }, { cond: READY }, { beltDR: 1 }]);
      const shut = 600 + Math.round(between(300, 8000));
      ev = [[0, { doorDR: 1 }], [300, { beltDR: 0 }], [600, what]];
      if (rand() < 0.2) ev.push([Math.round(between(700, shut)), { beltDR: 0 }]);
      ev.push([shut, { doorDR: 0 }]);
      t += shut;
    } else if (kind === 'beltGap') {
      // the driver's belt 0, the belts silent for a while (up to 40 s), back with every belt
      // unknown (3), and the driver 1 a moment later; or back with the driver 1 at once
      const gap = Math.round(pick([between(300, 25000), between(25000, 40000)]));
      const allUnknown = rand() < 0.7;
      script.push({ t: at, what: 'driver belt 0, belts silent ' + gap + ' ms, then ' + (allUnknown ? 'all 3, then ' : '') + 'driver 1' });
      h.at(at, (hh) => hh.car.set({ beltDR: 0 }, hh.t));
      h.at(at + 100, (hh) => hh.car.quiet(['belt'], true));
      h.at(at + 100 + gap, (hh) => {
        hh.car.quiet(['belt'], false);
        hh.car.set(allUnknown ? { beltDR: 3, beltPS: 3, beltRL: 3, beltRR: 3 } : { beltDR: 1 }, hh.t);
      });
      if (allUnknown) {
        const back = { beltDR: 1, beltPS: pick([0, 1]), beltRL: 0, beltRR: 0 };
        h.at(at + 300 + gap, (hh) => hh.car.set(back, hh.t));
      }
      t += 300 + gap;
      continue;
    }
    else if (kind === 'profile') ev = [[0, { profile: pick([0, 1, 2, 3, 4, 5, 6, 10, 14, 15]) }]];
    else if (kind === 'profileRecall') {
      // a profile recall seen by nobody: the driver's seat moves by itself (no car signal says so); when easy exit
      // was off, the out position check finds it away from its out position
      const off = Math.round(pick([-1, 1]) * between(30, 300));
      script.push({ t: at, what: 'driver profile recall (seen by nobody): seat SLV ' + (off > 0 ? '+' : '') + off + ' counts by itself' });
      h.at(at, (hh) => {
        const from = hh.car.seatAt(hh.t).SLV;
        let to = from + off;
        if (to < 28000 || to > 38000) to = from - off;
        hh.car.driveTo('SLV', to, hh.t);
      });
      continue;
    }
    else if (kind === 'door') ev = [[0, { doorDR: pick([0, 1]) }]];
    else if (kind === 'doorPS') ev = [[0, { doorPS: pick([0, 1]) }]];
    else if (kind === 'psSetting') {
      const on = rand() < 0.5;
      script.push({ t: at, what: 'passenger easy exit ' + (on ? 'on' : 'off') });
      h.at(at, (hh) => hh.settings(Object.assign({ enabled: true }, exit,
        { passenger: Object.assign({}, passengerExit, { enabled: on }) })));
      continue;
    }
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
    } else if (kind === 'clockStep' || kind === 'wakeStep') {
      // the car steps the wall clock by 1-10 s either way, with no sleep: at any time, or 0.2-8 s after a wake
      let stepAt = at;
      if (kind === 'wakeStep') {
        const ms = Math.round(pick([between(2000, 60000), between(60000, 36e6)]));
        script.push({ t: at, what: 'sleep ' + ms + ' ms' });
        h.sleep(at, ms);
        stepAt = at + 1000 + Math.round(between(200, 8000));
      }
      const step = clockStepMs();
      script.push({ t: stepAt, what: 'the wall clock steps ' + step + ' ms' });
      h.at(stepAt, (hh) => { hh.wallShift += step; });
      t = stepAt;
      continue;
    } else if (kind === 'stepOff') {
      // parked in P (the brake on, on a manual), the wall clock steps 1-10 s either way, then the switch-off
      if (quiet.speed || quiet.gear) continue;
      const step = clockStepMs();
      const offAt = 600 + Math.round(between(200, 3000));
      script.push({ t: at + 500, what: 'the wall clock steps ' + step + ' ms' });
      const stepOff = { at: at + offAt, heard: false };
      // the car sends a speed of 0 only when it changes: whether the core had one when the clock stepped
      h.at(at + 500, (hh) => { stepOff.heard = hh.state.car.speedKmh !== null; hh.wallShift += step; });
      stepOffs.push(stepOff);
      ev = [[0, { speedKmh: 0 }], [300, auto ? { gear: GEAR.P } : { brake: 1 }], [offAt, { cond: ENDING }],
        [offAt + 240, { cond: RESIDING }]];
      t += offAt + 240;
    } else if (kind === 'seatSwitch') {
      // the driver holds the seat switch: any axis, either way
      const axis = pick(P.AXES);
      const dir = pick([P.PLUS, P.MINUS]);
      const ms = Math.round(between(200, 3000));
      script.push({ t: at, what: 'seat switch ' + axis + ' ' + (dir === P.PLUS ? '+' : '-') + ' ' + ms + ' ms' });
      h.at(at, (hh) => hh.car.seatSwitch(axis, dir, hh.t, ms));
      continue;
    } else if (kind === 'psSeatSwitch') {
      const axis = pick(P.AXES);
      const dir = pick([P.PLUS, P.MINUS]);
      const ms = Math.round(between(200, 3000));
      script.push({ t: at, what: 'passenger seat switch ' + axis + ' ' + (dir === P.PLUS ? '+' : '-') + ' ' + ms + ' ms' });
      h.at(at, (hh) => hh.car.seatSwitch(axis, dir, hh.t, ms, 'passenger'));
      continue;
    } else if (kind === 'seatSignal') {
      // the car's own seat switch signals (0xb512 0x8017 driver, 0xb512 0x8015 passenger): a random seat
      // and a random switch value (bytes 0-3 01/02, byte 9 memory 1/2 for the driver or 01/02 for the passenger)
      // held, then released
      const seat = rand() < 0.5 ? 'driver' : 'passenger';
      const byte = pick([0, 1, 2, 3, 9]);
      const value = pick([0x01, 0x02]);
      const pair = [[byte, value]];
      const name = ['fore-aft', 'height', 'backrest', 'tilt'][byte];
      const what = byte === 9 && seat === 'driver' ? 'memory ' + value : (byte === 9 ? 'byte 9 = 0' + value : name + ' 0' + value);
      const field = seat === 'passenger' ? 'seatPS' : 'seatDR';
      const ms = Math.round(between(100, 3000));
      script.push({ t: at, what: seat + ' seat switch signal ' + what + ' held ' + ms + ' ms' });
      const on = {}; on[field] = pair;
      const off = {}; off[field] = null;
      h.at(at, (hh) => hh.car.set(on, hh.t));
      h.at(at + ms, (hh) => hh.car.set(off, hh.t));
      continue;
    } else if (kind === 'fold') {
      // the backrest folded for rear access: the seat drives forward by itself (~8 s), and back exactly when it is
      // raised (workspace car-docs/vehicle-signals.md)
      const back = Math.round(between(2000, 10000));
      script.push({ t: at, what: 'fold, raised ' + back + ' ms after the forward move' });
      foldAt(h, at, 'driver', back, folds);
      t += 30000;
      continue;
    } else if (kind === 'foldExit') {
      // the driver switches off (or the passenger unbuckles) and someone folds that front backrest while the exit
      // may be running: the seat drives forward by itself, and back when the backrest is raised
      const seat = pick(SEATS);
      const fold = Math.round(between(700, 4500));
      const back = Math.round(between(2000, 10000));
      ev = seat === 'driver' ? [[0, { cond: ENDING }], [240, { cond: RESIDING }]] : [[0, { beltPS: 1 }], [300, { beltPS: 0 }]];
      script.push({ t: at + fold, what: seat + ' fold, raised ' + back + ' ms after the forward move' });
      foldAt(h, at + fold, seat, back, folds);
      t += 20000;
    } else if (kind === 'foldReturn') {
      // while a seat may be Out, someone folds its backrest to get in behind it and raises it again, and that seat's
      // person buckles in (door shut) at some moment from before the raise to after the module's drive back
      const seat = pick(SEATS);
      const back = Math.round(between(1000, 6000));
      const buckle = Math.round(between(-1500, 12000));   // from the raise
      script.push({ t: at, what: seat + ' fold, raised ' + back + ' ms after the forward move, buckled ' + buckle +
        ' ms after the raise' });
      const belt = seat === 'driver' ? 'beltDR' : 'beltPS';
      const door = seat === 'driver' ? 'doorDR' : 'doorPS';
      const unb = {}; unb[belt] = 0; unb[door] = 0;
      const buc = {}; buc[belt] = 1;
      h.at(at, (hh) => hh.car.set(unb, hh.t));
      foldAt(h, at, seat, back, folds, (raisedAt) => h.at(Math.max(at + 100, raisedAt + buckle), (hh) => hh.car.set(buc, hh.t)));
      t += 30000;
    } else if (kind === 'failing') {
      // the seat module stops answering for a while (tries again, Fault after three)
      const ms = Math.round(between(2000, 40000));
      script.push({ t: at, what: 'the seat module silent for ' + ms + ' ms' });
      silent.push([at, at + ms]);
      h.at(at, (hh) => { hh.car.o.silentGateway = true; });
      h.at(at + ms, (hh) => { hh.car.o.silentGateway = false; });
      continue;
    } else if (kind === 'failStop') {
      // a move starts (a switch-off, or the driver buckling in), the seat module falls silent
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
      // the master switch off, or Comfort's easy exit switched on in the Seats app, often while the seat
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
  // the end: easy exit stays as it is, nothing more happens for 40 s, as an exit may wait 20 s for the seat module
  // before it starts (80 s after the seat module was silent: a failed try waits 3 s for each request, and the next
  // try follows)
  const end = Math.max(t, silent.length ? silent[silent.length - 1][1] : 0) + (silent.length ? 80000 : 40000);

  const run = { h: h, seed: seed, auto: auto, saved: saved, start: car, script: script, end: end,
    moveFrom: { driver: 0, passenger: 0 },
    moves: [], rearBlock: { driver: exit.rearBlock !== false,
      passenger: (passengerExit.rearBlock !== undefined ? passengerExit.rearBlock : exit.rearBlock) !== false }, rlHeard: null, rrHeard: null, rlShift: 0, rearReturns: 0, jobsSeen: 0,
    faults: 0, silent: silent,
    notStandingSince: null, disabledSince: { driver: null, passenger: null }, disabledMoves: 0,
    stopHeard: { driver: null, passenger: null }, failingStops: 0, folds: folds, foldHit: { driver: null, passenger: null }, foldStops: 0,
    modWallShift: -1, mod: null, moduleWaits: 0, moduleReturns: 0, foldHeardStops: 0,
    stopsOnPurpose: [], rearMemory: { driver: false, passenger: false }, rearCond: null, rearWallShift: 0,
    seatHeld: { driver: null, passenger: null }, seatMemDR: null, seatWallShift: 0,
    seatPressed: { driver: false, passenger: false }, seatPressAt: { driver: null, passenger: null }, seatPresses: 0,
    memDropPending: false, gwOutstanding: null, gwOutstandingAt: 0,
    psPrevBelt: null, psWallShift: 0, psUnbuckle: false, psBuckle: false, psExits: 0, psReturns: 0,
    waitingExits: 0, buckleDuringExit: 0, unbuckleDuringReturn: 0, bothMoving: 0, psUnknownBelts: 0, quickStoppingBelts: 0,
    doorWaits: 0, doorReturns: 0, zeroAt: null, lateBuckles: 0, buckleAgainDR: 0, buckleAgainPS: 0,
    wallSeen: 0, bootSeen: 0, slept: false, stepped: false, wakes: 0, steps: 0, stepsNearWake: 0, stepOffs: stepOffs, stepExits: 0,
    leave: freshLeave(null), leaveWakes: 0, leaveExits: 0, leaveDropped: 0, leaveBuckles: 0, leaveWaits: 0,
    profileHeard: null, profileWallShift: 0, exitProfile: null, profileBlocked: false, profileDrops: 0, unknownProfilesOut: 0 };
  run.truth = () => {
    const c = h.car.c;
    // the manual-car rule: a car the backend has never seen in P stands on the speed alone
    const standing = c.speedKmh < 0.5 && (h.state.automatic ? c.gear === GEAR.P : true);
    return { standing: standing, remoteStart: c.remoteStart, cond: c.cond, gear: c.gear, speedKmh: c.speedKmh, brake: c.brake };
  };
  h.observe((hh, input, before, r) => {
    // a head-unit sleep makes every reading stale (run.wakes counts them): the boot clock jumped against the
    // monotonic one; a step of the wall clock alone is no sleep (core.js)
    run.slept = hh.bootShift !== run.bootSeen;
    run.stepped = hh.wallShift - run.wallSeen !== hh.bootShift - run.bootSeen;
    if (run.slept) run.wakes++;
    run.bootSeen = hh.bootShift;
    run.wallSeen = hh.wallShift;
    SEATS.forEach((seat) => {
      const b = seatState(before, seat), a = seatState(r.state, seat);
      if (MOVING.indexOf(b.phase) < 0 && MOVING.indexOf(a.phase) >= 0) {
        run.moves.push({ t: hh.t, phase: a.phase, seat: seat, input: input.line || input.kind });
      }
    });
    if (!before.motion && !before.passenger.motion && r.state.motion && r.state.passenger.motion) run.bothMoving++;
    else if (before.motion && !before.passenger.motion && r.state.passenger.motion) run.bothMoving++;
    else if (!before.motion && before.passenger.motion && r.state.motion) run.bothMoving++;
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

// ---- running the seeds: in this process or over workers, with the same output

const FULL_RUNS = 2000;
const QUICK_RUNS = 200;
const CHUNK = 10;   // seeds handed to a worker at a time
const COUNTERS = ['exits', 'returns', 'rearStops', 'blocked', 'faults', 'rearReturns', 'disabledMoves', 'failingStops',
  'rearMemoryBlocks', 'seatPresses', 'bothMoving', 'waitingExits', 'buckleDuringExit', 'unbuckleDuringReturn', 'psExits',
  'psReturns', 'psUnknownBelts', 'quickStoppingBelts', 'doorWaits', 'doorReturns', 'lateBuckles', 'buckleAgainDR',
  'buckleAgainPS', 'profileDrops', 'unknownProfilesOut', 'foldStops', 'moduleWaits', 'moduleReturns', 'foldHeardStops',
  'steps', 'stepsNearWake', 'stepExits', 'leaveExits', 'leaveDropped', 'leaveBuckles', 'leaveWaits'];

function zero() { const t = {}; COUNTERS.forEach((k) => { t[k] = 0; }); return t; }
function add(t, more) { COUNTERS.forEach((k) => { t[k] += more[k]; }); return t; }

// One passed run's counts.
function tally(t, run) {
  run.moves.forEach((m) => { if (m.phase === 'exiting') t.exits++; else t.returns++; });
  t.rearStops += run.h.logs.filter((l) => /rear-(left|right) belt buckled during the exit/.test(l)).length;
  t.rearMemoryBlocks += run.h.logs.filter((l) => /was buckled during the drive: blocked/.test(l)).length;
  t.blocked += run.h.logs.filter((l) => /rear-(left|right) belt .*: blocked/.test(l)).length;
  ['faults', 'rearReturns', 'disabledMoves', 'failingStops', 'seatPresses', 'bothMoving', 'waitingExits', 'buckleDuringExit',
    'unbuckleDuringReturn', 'psExits', 'psReturns', 'psUnknownBelts', 'quickStoppingBelts', 'doorWaits', 'doorReturns',
    'lateBuckles', 'buckleAgainDR', 'buckleAgainPS', 'profileDrops', 'unknownProfilesOut', 'foldStops', 'moduleWaits',
    'moduleReturns', 'foldHeardStops', 'steps', 'stepsNearWake', 'stepExits', 'leaveExits', 'leaveDropped',
    'leaveBuckles', 'leaveWaits'].forEach((k) => { t[k] += run[k]; });
}

// The runs must reach the cases that matter, or they prove little: what falls short of that, for this many runs.
function coverage(t, runs) {
  return [
    [t.exits > runs / 5 && t.returns > runs / 20, 'too few moves: ' + t.exits + ' exits, ' + t.returns + ' returns'],
    [t.rearStops > runs / 200 && t.blocked > runs / 50, 'too few rear passenger blocks: ' + t.blocked + ' switch-offs, ' +
      t.rearStops + ' exits stopped'],
    [t.faults > runs / 200, 'too few faults: ' + t.faults],
    [t.disabledMoves > runs / 100, 'too few moves stopped by Disabled: ' + t.disabledMoves],
    [t.failingStops > runs / 100, 'too few stops during a failing move: ' + t.failingStops],
    [t.rearReturns > runs / 100, 'too few rearward returns meeting a rear passenger: ' + t.rearReturns],
    [t.rearMemoryBlocks > runs / 100, 'too few remembered-belt blocks: ' + t.rearMemoryBlocks],
    [t.seatPresses > runs / 2, 'too few seat switch signal presses: ' + t.seatPresses],
    [t.bothMoving > runs / 100, 'too few runs with both seats moving at once: ' + t.bothMoving],
    [t.waitingExits > runs / 200, 'too few waiting passenger exits: ' + t.waitingExits],
    [t.buckleDuringExit > runs / 500, 'too few passenger buckles during an exit: ' + t.buckleDuringExit],
    [t.unbuckleDuringReturn > runs / 500, 'too few passenger unbuckles during a return: ' + t.unbuckleDuringReturn],
    [t.psExits > runs / 25 && t.psReturns > runs / 50, 'too few passenger moves: ' + t.psExits + ' exits, ' + t.psReturns + ' returns'],
    [t.psUnknownBelts > runs / 20, 'too few unknown passenger belt values: ' + t.psUnknownBelts],
    [t.quickStoppingBelts > runs / 20, 'too few passenger belt changes while a stopped move was ending: ' + t.quickStoppingBelts],
    [t.doorWaits > runs / 20 && t.doorReturns > runs / 50, 'too few door-open triggers: ' + t.doorWaits + ' remembered, ' +
      t.doorReturns + ' returned at the door'],
    [t.lateBuckles > runs / 50, 'too few buckles through unknown belt values: ' + t.lateBuckles],
    [t.buckleAgainDR > runs / 100 && t.buckleAgainPS > runs / 100, 'too few buckle-again hints: ' + t.buckleAgainDR +
      ' driver, ' + t.buckleAgainPS + ' passenger'],
    [t.profileDrops > runs / 50 && t.unknownProfilesOut > runs / 200, 'too few driver profile changes while Out: ' +
      t.profileDrops + ' known, ' + t.unknownProfilesOut + ' not known'],
    [t.foldStops > runs / 100, 'too few exits met by a fold: ' + t.foldStops],
    [t.moduleWaits > runs / 50 && t.moduleReturns > runs / 100, 'too few returns waiting for the seat module: ' +
      t.moduleWaits + ' waited, ' + t.moduleReturns + ' returned after it'],
    [t.foldHeardStops > runs / 200, 'too few moves stopped by a heard fold: ' + t.foldHeardStops],
    [t.steps > runs / 2 && t.stepsNearWake > runs / 20 && t.stepExits > runs / 50, 'too few wall-clock steps: ' +
      t.steps + ' (' + t.stepsNearWake + ' near a wake), ' + t.stepExits + ' exits after one'],
    [t.leaveExits > runs / 10 && t.leaveBuckles > runs / 100 && t.leaveWaits > runs / 50 && t.leaveDropped > runs / 200,
      'too few exits on unbuckling: ' + t.leaveExits + ', ' + t.leaveBuckles + ' stopped by a buckle, ' + t.leaveWaits +
      ' waiting for the seat module, ' + t.leaveDropped + ' dropped while waiting'],
  ].filter((c) => !c[0]).map((c) => c[1]);
}

function summary(t, runs, first) {
  return runs + ' random runs (seeds ' + first + '-' + (first + runs - 1) + '), ' + INVARIANTS.length +
    ' invariants, ' + t.exits + ' exits, ' + t.returns + ' returns, ' + t.psExits + ' passenger exits, ' + t.psReturns +
    ' passenger returns, ' + t.blocked + ' blocked (' + t.rearMemoryBlocks + ' by the remembered belt), ' + t.rearStops +
    ' stopped by a rear buckle, ' + t.rearReturns + ' rearward returns met by one, ' + t.disabledMoves +
    ' moves stopped by Disabled, ' + t.failingStops + ' stops during a failing move, ' + t.seatPresses +
    ' seat switch presses, ' + t.bothMoving + ' both moving, ' + t.waitingExits + ' waiting passenger exits, ' +
    t.buckleDuringExit + ' buckles during an exit, ' + t.unbuckleDuringReturn + ' unbuckles during a return, ' +
    t.psUnknownBelts + ' unknown passenger belts, ' + t.quickStoppingBelts + ' belt changes while stopping, ' +
    t.doorWaits + ' door-open triggers (' + t.doorReturns + ' returned at the door), ' + t.lateBuckles +
    ' buckles through unknown, ' + t.buckleAgainDR + ' driver and ' + t.buckleAgainPS +
    ' passenger buckle-again hint steps, ' + t.profileDrops + ' profile changes while Out (' + t.unknownProfilesOut +
    ' not known), ' + t.foldStops + ' exits met by a fold, ' + t.moduleWaits + ' return events waiting for the seat ' +
    'module (' + t.moduleReturns + ' returned after it), ' + t.foldHeardStops + ' moves stopped by a heard fold, ' +
    t.steps + ' wall-clock steps (' + t.stepsNearWake + ' near a wake, ' + t.stepExits + ' exits after one), ' +
    t.leaveExits + ' exits on unbuckling (' + t.leaveBuckles + ' stopped by a buckle, ' + t.leaveWaits +
    ' waiting for the seat module, ' + t.leaveDropped + ' dropped while waiting), ' + t.faults + ' faults';
}

// The test hook: AUTOMATIONS_RANDOM_FAIL_SEEDS=7,12,crash:9
function hook() {
  const fail = {}, crash = {};
  String(process.env.AUTOMATIONS_RANDOM_FAIL_SEEDS || '').split(',').forEach((w) => {
    const m = /^(crash:)?(\d+)$/.exec(w.trim());
    if (m) (m[1] ? crash : fail)[+m[2]] = true;
  });
  return { fail: fail, crash: crash };
}

// What a failed seed prints (the run made again when the failure came before it existed).
function failureText(seed, e) {
  const again = e.run || makeRun(seed);
  const lines = ['FAIL ' + (e.invariant || 'the run threw') + '\n     seed ' + seed + ' (replay: node test/easy-exit/random-test.js 1 ' +
    seed + ')\n     ' + (e && e.message || e)];
  lines.push('     car: ' + (again.auto ? 'automatic' : 'manual') + (again.saved ? ', automatic saved' : '') + ', starts ' +
    JSON.stringify(again.start));
  again.script.slice().sort((a, b) => a.t - b.t).forEach((x) => lines.push('     ' + x.t + ' ' + x.what));
  lines.push('     core log (last 15, at ' + again.h.t + ' ms):');
  again.h.logs.slice(-15).forEach((l) => lines.push('       ' + l));
  return lines.join('\n');
}

// Seeds [from, to): their counts, or the first one that failed (later seeds of the chunk are not run).
function runChunk(from, to, h) {
  const t = zero();
  for (let seed = from; seed < to; seed++) {
    if (h.crash[seed]) process.exit(3);
    let run = null;
    try {
      if (h.fail[seed]) {
        const e = new Error('seed ' + seed + ' fails on purpose (AUTOMATIONS_RANDOM_FAIL_SEEDS)');
        e.invariant = 'the test hook';
        throw e;
      }
      run = runOne(seed);
    } catch (e) {
      return { totals: t, failure: { seed: seed, text: failureText(seed, e), message: String(e && e.message || e).split('\n')[0] } };
    }
    tally(t, run);
  }
  return { totals: t, failure: null };
}


// Runs seeds [first, first + runs) over n workers (1: here); done({ totals, failure, crash }).
function schedule(first, runs, n, done) {
  const h = hook();
  const end = first + runs;
  const size = Math.max(1, Math.min(CHUNK, Math.ceil(runs / n)));
  const totals = zero();
  let failure = null;
  if (n === 1) {
    for (let from = first; from < end; from += size) {
      const r = runChunk(from, Math.min(from + size, end), h);
      add(totals, r.totals);
      if (r.failure) { failure = r.failure; break; }
    }
    done({ totals: totals, failure: failure, crash: null });
    return;
  }
  let next = first;
  let alive = n;
  let crash = null;
  let crashFrom = first;
  // a chunk is handed out only below the lowest failing seed so far: every seed under it is still run, so the
  // failure reported is the one a single process would have reported
  const give = (child) => {
    const limit = failure ? Math.min(end, failure.seed) : end;
    if (crash || next >= limit) { child.chunk = null; child.send({ quit: true }); return; }
    child.chunk = [next, Math.min(next + size, limit)];
    next = child.chunk[1];
    child.send({ from: child.chunk[0], to: child.chunk[1] });
  };
  for (let i = 0; i < n; i++) {
    const child = fork(__filename, ['--worker']);
    child.on('message', (m) => {
      add(totals, m.totals);
      if (m.failure && (!failure || m.failure.seed < failure.seed)) failure = m.failure;
      give(child);
    });
    child.on('exit', (code, signal) => {
      if ((code !== 0 || child.chunk) && !crash) {
        crash = 'a worker exited (' + (signal || 'exit ' + code) + ')' + (child.chunk ? ' while running seeds ' +
          child.chunk[0] + '-' + (child.chunk[1] - 1) : '');
        crashFrom = child.chunk ? child.chunk[0] : first;
      }
      // a failing seed below the seeds that crashed is what a single process would have reported
      if (--alive === 0) done({ totals: totals, failure: failure, crash: failure && failure.seed < crashFrom ? null : crash });
    });
    give(child);
  }
}

function worker() {
  const h = hook();
  process.on('disconnect', () => process.exit(0));   // the parent is gone
  process.on('message', (m) => {
    if (m.quit) { process.disconnect(); return; }
    process.send(runChunk(m.from, m.to, h));
  });
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--worker') { worker(); return; }
  const quick = args.indexOf('--quick') >= 0;
  const pos = args.filter((a) => a !== '--quick');
  const runs = +(pos[0] || (quick ? QUICK_RUNS : FULL_RUNS));
  const first = +(pos[1] || 1);
  const tag = '(random, node ' + process.version + ')';
  let w;
  try { w = workerCount(runs, 'run'); } catch (e) { console.log('FAILED ' + tag + ': ' + e.message); process.exitCode = 2; return; }
  console.log('# random-test: ' + w.n + (w.n === 1 ? ' worker, serial' : ' workers') + ' (' + w.why + ')');
  const started = Date.now();
  schedule(first, runs, w.n, (r) => {
    if (r.crash) {
      console.log('FAILED ' + tag + ': ' + r.crash);
      process.exitCode = 1;
      return;
    }
    if (r.failure) {
      console.log(r.failure.text);
      console.log('FAILED ' + tag + ': seed ' + r.failure.seed + ': ' + r.failure.message);
      process.exitCode = 1;
      return;
    }
    const short = coverage(r.totals, runs);
    const secs = ((Date.now() - started) / 1000).toFixed(1) + ' s ' + tag;
    if (quick) {
      short.forEach((s) => console.log('coverage below the full run\'s bar: ' + s));
      console.log('PASSED (quick, coverage not asserted): ' + summary(r.totals, runs, first) + ', ' + secs);
      return;
    }
    if (short.length) {
      short.forEach((s) => console.log('coverage: ' + s));
      console.log('FAILED ' + tag + ': coverage: ' + short[0]);
      process.exitCode = 1;
      return;
    }
    console.log('PASSED: ' + summary(r.totals, runs, first) + ', ' + secs);
  });
}

if (require.main === module) main();

module.exports = { INVARIANTS: INVARIANTS, runOne: runOne, makeRun: makeRun };
