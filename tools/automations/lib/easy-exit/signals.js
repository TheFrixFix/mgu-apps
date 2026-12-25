// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit: the car's signals, decoded from the helper's event lines into what the state machine needs. Pure.
// Node 8 compatible.
//
// The car part of the core's state: { cond, gear, gearAt, speedKmh, speedAt, brake, beltDR, beltPS, beltRL, beltRR,
// occPS, doorDR, doorPS, remoteStart, remoteStartSure, seatDR, seatPS, seatMemDR, beltDRZeroAt, beltDRSure, profile,
// profileSure, profileAt, posDR, posPS, posDRAt, posPSAt, foldDR, foldPS, foldDRGoneAt, foldPSGoneAt } (null while
// unheard; times are the monotonic ms they were heard at). The byte layouts and values of each signal:
// docs/automations-protocol.md, "What the core subscribes to".
//
//   onEvent(car, ev, now) -> edges     decodes one helper event into the car part and returns its edges:
//                                      switched-off, switched-on, buckled (late) / unbuckled, door-opened,
//                                      seat-switch-pressed, seat-memory-pressed; a value first heard is no edge
//   standing, staleAt                  whether the car stands now, and when that reading goes stale
//   gettingOut                         whether the driver is getting out in P without switching off (unbuckled, the
//                                      door open, the car on or a remote start active), or what rules it out
//   doorShut, switchedOn, rearLeftBuckled, rearRightBuckled, passengerUnbuckled, passengerBuckled,
//   passengerOccupied, seatHeld, memoryPressed, knownProfile, folded
//                                      the levels the state machine checks, each from the values heard now
//   exitProfile                        the driver profile number an exit starting now saves
//   moduleBusy, moduleIdleAt           whether the seat module moves a seat by itself now (its backrest folded, or
//                                      its own fore-aft position changed within MODULE_QUIET_MS), and from when not
//   exitIdleAt                         the same for the driver's exit on unbuckling, a driver profile change included
//   forgetMovedSince(car, at)          the driver's position changes heard from then on were our own move's
//   switchText(bytes)                  readable text of a seat switch payload, for the decision log
'use strict';

const P = require('./protocol');

// VehicleCondition, byte 5 (byte 0 usually repeats it, but a standby sample had 00 there).
const COND = { READY: 0x08, DRIVING: 0x0a, ENDING: 0x0c, RESIDING: 0x05, STANDBY: 0x03 };
const GEAR_P = 3;
const STANDING_KMH = 0.5;
const GEAR_FRESH_MS = 2000;   // the car repeats the gear every ~0.5-0.7 s (at most 1.05 s seen)

const BELT_BUCKLED = 1;
const BELT_UNBUCKLED = 0;
const BELT_UNKNOWN = 3;
const ALIVE_UNAVAILABLE = 15;
const REMOTE_START_ACTIVE = 2;
// A driver's belt 0 -> unknown -> 1 counts as a buckle within this long of the last 0 (visit 8's R: the belts
// went silent 18 s, came back all 3, then the driver 1)
const LATE_BUCKLE_MS = 30000;
// The seat module sends its own position about once a second while it moves a seat: a seat counts as still once
// its fore-aft byte has not changed, and its backrest has not been folded, for this long. After a raise the car drops
// the fold message up to 1.6 s before the module's first position event (visit 2), so the fold's going away starts
// the same wait.
const MODULE_QUIET_MS = 2000;
// Check Control IDs (0xb51b 0x801c): a front backrest not locked (folded)
const CC_FOLD_DR = 0x0117;
const CC_FOLD_PS = 0x0118;

// beltDRZeroAt: when the driver's belt was last heard 0 with only unknown values since, else null.
// beltDRSure: the driver's belt when last heard exactly 0 or 1. profileSure: the last known driver profile number,
// also one heard before a sleep (the core keeps it across a wake, not across a helper restart); profileAt: when it last
// changed to another (not when first heard since the start or a helper restart).
// posDR / posPS: the seat module's own fore-aft byte; posDRAt / posPSAt: when it last changed (not when first heard).
// foldDR / foldPS: that front backrest heard folded; foldDRGoneAt / foldPSGoneAt: when the fold was last heard gone.
// remoteStartSure: "no remote start" can be relied on: its value, or the car on, was heard since the start or the last
// wake (a later one is a change, which the car sends). Until then one may be running unheard.
function init() {
  return { cond: null, gear: null, gearAt: null, speedKmh: null, speedAt: null, brake: null, beltDR: null, beltPS: null,
    beltRL: null, beltRR: null, occPS: null, doorDR: null, doorPS: null, remoteStart: null, remoteStartSure: false,
    seatDR: null, seatPS: null,
    seatMemDR: null, beltDRZeroAt: null, beltDRSure: null, profile: null, profileSure: null, profileAt: null,
    posDR: null, posPS: null, posDRAt: null, posPSAt: null, foldDR: null, foldPS: null, foldDRGoneAt: null, foldPSGoneAt: null };
}

function isOn(cond) { return cond === COND.READY || cond === COND.DRIVING; }

// Both backrests as not folded from now; one that was heard folded counts as having gone away now.
function forgetFolds(car, now) {
  if (car.foldDR === true) car.foldDRGoneAt = now;
  if (car.foldPS === true) car.foldPSGoneAt = now;
  if (car.foldDR !== null) car.foldDR = false;
  if (car.foldPS !== null) car.foldPS = false;
}

// The belts message's CRC over bytes 1-6 (workspace car-docs/vehicle-signals.md, from our own probe).
function crc3530(b) {
  let c = 0;
  for (let i = 1; i < b.length; i++) { c ^= b[i]; for (let k = 0; k < 8; k++) c = ((c << 1) & 255) ^ ((c & 128) ? 0x1d : 0); }
  return c ^ 0x21;
}

// One event { key, hex } at time now -> the edges it makes: [{ type: 'switched-off' }, ...]. Updates car.
// Events often arrive twice: everything here is a level, or an edge of one.
function onEvent(car, ev, now) {
  const b = P.bytes(ev.hex);
  const edges = [];
  if (ev.key === P.EV.cond && b.length >= 6) {
    const prev = car.cond;
    car.cond = b[5];
    // From ready-to-drive or driving to ending or residing; auto start/stop stays driving
    if ((prev === COND.READY || prev === COND.DRIVING) && (car.cond === COND.ENDING || car.cond === COND.RESIDING)) {
      edges.push({ type: 'switched-off' });
    }
    if (prev !== null && !isOn(prev) && isOn(car.cond)) edges.push({ type: 'switched-on' });
    // the car stops updating the Check Control list once off: a fold heard before cannot be seen going away, so it
    // is forgotten now, as if it went away (only the module's own positions count while off)
    if (!isOn(car.cond)) forgetFolds(car, now);
    else car.remoteStartSure = true;
  } else if (ev.key === P.EV.gear && b.length >= 1) {
    car.gear = b[0];
    car.gearAt = now;
  } else if (ev.key === P.EV.speed && b.length >= 2) {
    const raw = (b[0] << 8) | b[1];
    car.speedKmh = raw === 0xffff ? null : raw / 64;
    car.speedAt = now;
  } else if (ev.key === P.EV.brake && b.length >= 1) {
    car.brake = b[0];
  } else if (ev.key === P.EV.belt && b.length >= 7) {
    // a bad CRC or an unavailable alive counter: the belts and occupancy are unknown
    const ok = crc3530(b) === b[0] && (b[1] & 15) !== ALIVE_UNAVAILABLE;
    const prevDR = car.beltDR, prevPS = car.beltPS;
    car.beltDR = ok ? b[2] & 3 : null;
    car.beltPS = ok ? b[3] & 3 : null;
    car.occPS = ok ? (b[3] >> 2) & 7 : null;
    car.beltRL = ok ? b[4] & 3 : null;
    car.beltRR = ok ? b[5] & 3 : null;
    const zeroAt = car.beltDRZeroAt;
    const unknown = (v) => v === null || v === BELT_UNKNOWN;
    if (car.beltDR === BELT_UNBUCKLED) car.beltDRZeroAt = now;
    else if (!unknown(car.beltDR)) car.beltDRZeroAt = null;
    if (prevDR === BELT_UNBUCKLED && car.beltDR === BELT_BUCKLED) edges.push({ type: 'buckled', seat: 'driver' });
    else if (unknown(prevDR) && car.beltDR === BELT_BUCKLED && zeroAt !== null && now - zeroAt <= LATE_BUCKLE_MS) {
      edges.push({ type: 'buckled', seat: 'driver', late: true });
    }
    if (prevPS === BELT_UNBUCKLED && car.beltPS === BELT_BUCKLED) edges.push({ type: 'buckled', seat: 'passenger' });
    // the driver's also through unknown values
    if (car.beltDRSure === BELT_BUCKLED && car.beltDR === BELT_UNBUCKLED) edges.push({ type: 'unbuckled', seat: 'driver' });
    if (car.beltDR === BELT_BUCKLED || car.beltDR === BELT_UNBUCKLED) car.beltDRSure = car.beltDR;
    if (prevPS === BELT_BUCKLED && car.beltPS === BELT_UNBUCKLED) edges.push({ type: 'unbuckled', seat: 'passenger' });
  } else if (ev.key === P.EV.door && b.length >= 3) {
    const prevDR = car.doorDR, prevPS = car.doorPS;
    car.doorDR = b[2] === 0 ? 'shut' : b[2] === 1 ? 'open' : null;
    car.doorPS = b[3] === undefined ? null : b[3] === 0 ? 'shut' : b[3] === 1 ? 'open' : null;
    if (prevDR !== 'open' && car.doorDR === 'open') edges.push({ type: 'door-opened', seat: 'driver' });
    if (prevPS !== 'open' && car.doorPS === 'open') edges.push({ type: 'door-opened', seat: 'passenger' });
  } else if (ev.key === P.EV.remote && b.length >= 6) {
    car.remoteStart = b[5] === REMOTE_START_ACTIVE;
    car.remoteStartSure = true;
  } else if (ev.key === P.EV.profile && b.length >= 1) {
    car.profile = b[0];
    if (knownProfile(car.profile)) {
      if (car.profileSure !== null && car.profileSure !== car.profile) car.profileAt = now;
      car.profileSure = car.profile;
    }
  } else if ((ev.key === P.EV.interlock || ev.key === P.EV.interlockPS) && b.length >= 2) {
    // StatusSeatBackInterlock DR / PS: byte 1 the fore-aft position; only its change counts
    const sfx = ev.key === P.EV.interlock ? 'DR' : 'PS';
    if (car['pos' + sfx] !== null && car['pos' + sfx] !== b[1]) car['pos' + sfx + 'At'] = now;
    car['pos' + sfx] = b[1];
  } else if (ev.key === P.EV.checkControl && b.length >= 8 && (car.cond === null || isOn(car.cond))) {
    // MenuCCMessage: the active IDs in bytes 2-3, 4-5, 6-7 (ignored while the car is known off)
    const ids = [(b[2] << 8) | b[3], (b[4] << 8) | b[5], (b[6] << 8) | b[7]];
    [['DR', CC_FOLD_DR], ['PS', CC_FOLD_PS]].forEach((x) => {
      const was = car['fold' + x[0]];
      car['fold' + x[0]] = ids.indexOf(x[1]) >= 0;
      if (was === true && !car['fold' + x[0]]) car['fold' + x[0] + 'GoneAt'] = now;
    });
  } else if ((ev.key === P.EV.seat || ev.key === P.EV.seatPS) && b.length >= 15) {
    // StatusSeatAdjustmentDR (0xb512 0x8017) and statusSeatAdjustmentPS (0xb512 0x8015), same 15-byte layout
    // (workspace car-docs/vehicle-signals.md, visit 8): any non-zero byte 0-3 or 9 is held (whatever its value);
    // otherwise bytes 4-8 all 00 is released; otherwise unknown. Bytes 10-14 (always 01) are ignored.
    const driver = ev.key === P.EV.seat;
    const held = b[0] !== 0 || b[1] !== 0 || b[2] !== 0 || b[3] !== 0 || b[9] !== 0;
    const released = b[4] === 0 && b[5] === 0 && b[6] === 0 && b[7] === 0 && b[8] === 0;
    const state = held ? true : released ? false : null;
    if (driver) {
      const prev = car.seatDR, prevMem = car.seatMemDR;
      car.seatDR = state;
      car.seatMemDR = b[9] === 0 ? 0 : b[9] === 1 ? 1 : b[9] === 2 ? 2 : null;
      if (prev === false && state === true) edges.push({ type: 'seat-switch-pressed', seat: 'driver' });
      if (prevMem === 0 && (car.seatMemDR === 1 || car.seatMemDR === 2)) {
        edges.push({ type: 'seat-memory-pressed', seat: 'driver', button: car.seatMemDR });
      }
    } else {
      const prev = car.seatPS;
      car.seatPS = state;
      if (prev === false && state === true) edges.push({ type: 'seat-switch-pressed', seat: 'passenger' });
    }
  }
  return edges;
}

// Standing: the last speed heard under 0.5 km/h (no age limit: the car sends nothing while it
// stands, after one final 0), and on an automatic gear P heard within GEAR_FRESH_MS. A car that has never reported
// P (a manual, or one that reports gears but never P) stands on the speed alone (the parking brake is not
// used). Unheard means not standing; engine speed is never asked.
// automatic: the car has ever reported P (the core remembers it).
function standing(car, now, automatic) {
  if (car.speedKmh === null || !(car.speedKmh < STANDING_KMH)) return false;
  if (!automatic) return true;
  return car.gear === GEAR_P && car.gearAt !== null && now - car.gearAt <= GEAR_FRESH_MS;
}

// When standing() turns false by itself (the gear P heard last goes stale), or Infinity.
function staleAt(car, automatic) {
  return automatic && car.gearAt !== null ? car.gearAt + GEAR_FRESH_MS + 1 : Infinity;
}

function doorShut(car, seat) { return (seat === 'passenger' ? car.doorPS : car.doorDR) === 'shut'; }

// Ready to drive or driving, as last heard.
function switchedOn(car) { return isOn(car.cond); }

// The driver getting out without switching off, as heard now: the car on or a remote start heard active, standing in P
// (never on a car that hasn't reported P), the driver's belt exactly 0 and the driver's door open.
// -> { holds, why }: why names a heard value that rules it out, '' while it holds or something is only unheard.
function gettingOut(car, now, automatic) {
  let why = '';
  if (car.beltDR === BELT_BUCKLED) why = 'buckled';
  else if (car.doorDR === 'shut') why = 'the door shut';
  else if (car.cond !== null && !isOn(car.cond) && car.remoteStart !== true && car.remoteStartSure) why = 'the car is off';
  else if (car.gear !== null && car.gear !== GEAR_P) why = 'not in P';
  else if (car.speedKmh !== null && !(car.speedKmh < STANDING_KMH)) why = 'rolling';
  const holds = !why && automatic && car.beltDR === BELT_UNBUCKLED && car.doorDR === 'open' &&
    (isOn(car.cond) || car.remoteStart === true) && standing(car, now, automatic);
  return { holds: holds, why: why };
}

// A rear passenger behind the driver: the rear-left belt heard buckled (1). Not heard (since
// the start or a wake, or a bad CRC), unbuckled (0), no seat fitted (2; workspace car-docs/vehicle-signals.md) or the
// undefined 3 is no rear passenger. One who isn't belted can't be seen (this car has no rear occupancy sensor).
function rearLeftBuckled(car) { return car.beltRL === BELT_BUCKLED; }
function rearRightBuckled(car) { return car.beltRR === BELT_BUCKLED; }

// The passenger's belt heard as exactly unbuckled / buckled now (a bad CRC or unknown value is neither). The core
// checks these levels when a passenger move would start or stop.
function passengerUnbuckled(car) { return car.beltPS === BELT_UNBUCKLED; }
function passengerBuckled(car) { return car.beltPS === BELT_BUCKLED; }

// The passenger seat occupied (exactly 3; not heard, 0 empty, any other value counts as empty).
function passengerOccupied(car) { return car.occPS === 3; }

// A seat's switch heard held now, a level (also when first heard held): driver by default, or 'passenger'.
function seatHeld(car, seat) { return (seat === 'passenger' ? car.seatPS : car.seatDR) === true; }

// The driver's memory button heard held now: memory 1 or memory 2 (0xb512 0x8017 byte 9).
function memoryPressed(car) { return car.seatMemDR === 1 || car.seatMemDR === 2; }

// A driver profile number the car uses: the integers 0-6 and 10 (14 is the default profile, 15 none, and any other
// value, a non-integer or null while unheard is not known).
function knownProfile(v) { return typeof v === 'number' && v % 1 === 0 && ((v >= 0 && v <= 6) || v === 10); }

// The driver profile number an exit starting now saves: the known number heard, or with none heard since a wake the last
// one known before the sleep; null when neither (an unknown number heard, or nothing since the start).
function exitProfile(car) {
  if (knownProfile(car.profile)) return car.profile;
  return car.profile === null ? car.profileSure : null;
}

// A seat's front backrest heard folded now (driver by default, or 'passenger'); unheard is not folded.
function folded(car, seat) { return (seat === 'passenger' ? car.foldPS : car.foldDR) === true; }

// From when the seat module no longer moves a seat by itself, as heard: Infinity while its backrest is folded,
// MODULE_QUIET_MS after its fore-aft byte last changed or its fold last went away (the later), or null when neither
// was heard (unheard counts as not moving).
function moduleIdleAt(car, seat) {
  const sfx = seat === 'passenger' ? 'PS' : 'DR';
  if (car['fold' + sfx] === true) return Infinity;
  const times = [car['pos' + sfx + 'At'], car['fold' + sfx + 'GoneAt']].filter((t) => t !== null);
  return times.length ? Math.max.apply(null, times) + MODULE_QUIET_MS : null;
}

// The seat module moves that seat by itself now, as heard.
function moduleBusy(car, seat, now) {
  const at = moduleIdleAt(car, seat);
  return at !== null && now < at;
}

// From when the driver's seat may be moved out on unbuckling: as moduleIdleAt, and MODULE_QUIET_MS after the driver
// profile last changed (the car starts moving the seat to the new profile's position up to 1.2 s after that).
// null: nothing to wait for.
function exitIdleAt(car) {
  const module = moduleIdleAt(car, 'driver');
  if (car.profileAt === null) return module;
  const profile = car.profileAt + MODULE_QUIET_MS;
  return module === null ? profile : Math.max(module, profile);
}

// The driver's position changes heard since `at` were our own move's: they no longer count as the seat module moving.
function forgetMovedSince(car, at) {
  if (car.posDRAt !== null && car.posDRAt >= at) car.posDRAt = null;
}

// What the seat switch payload holds as human text, comma-separated in byte order; bytes 10-14 are ignored.
// Known values get their name; any other non-zero value in bytes 0-3/9 is "byte N = xx", and a non-zero byte 4-8
// is "byte N = xx (unknown)".
function switchText(bytes) {
  const b = bytes || [];
  const parts = [];
  const label = (i) => {
    const v = b[i];
    if (v === undefined || v === 0) return null;
    const other = 'byte ' + i + ' = ' + P.hexN(v, 2);
    if (i === 0) return v === 1 ? 'fore-aft forward' : v === 2 ? 'fore-aft rearward' : other;
    if (i === 1) return v === 1 ? 'height up' : v === 2 ? 'height down' : other;
    if (i === 2) return v === 1 ? 'backrest forward' : v === 2 ? 'backrest back' : other;
    if (i === 3) return v === 1 ? 'tilt up' : v === 2 ? 'tilt down' : other;
    if (i >= 4 && i <= 8) return other + ' (unknown)';
    if (i === 9) return v === 1 ? 'memory 1' : v === 2 ? 'memory 2' : other;
    return null;
  };
  for (let i = 0; i <= 9; i++) {
    const s = label(i);
    if (s) parts.push(s);
  }
  return parts.join(', ');
}

module.exports = { init: init, onEvent: onEvent, standing: standing, staleAt: staleAt, doorShut: doorShut, switchedOn: switchedOn,
  gettingOut: gettingOut,
  rearLeftBuckled: rearLeftBuckled, rearRightBuckled: rearRightBuckled, passengerUnbuckled: passengerUnbuckled,
  passengerBuckled: passengerBuckled, passengerOccupied: passengerOccupied,
  seatHeld: seatHeld, memoryPressed: memoryPressed, knownProfile: knownProfile, exitProfile: exitProfile, folded: folded,
  moduleIdleAt: moduleIdleAt, moduleBusy: moduleBusy, exitIdleAt: exitIdleAt, forgetMovedSince: forgetMovedSince, switchText: switchText, COND: COND, GEAR_P: GEAR_P };
