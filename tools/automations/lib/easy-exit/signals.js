// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit: the car's signals, decoded from the helper's event lines into what the state machine needs. Pure.
// Layouts from the workspace car-docs/vehicle-signals.md (car-tested). Node 8 compatible.
//
// The car part of the core's state: { cond, gear, gearAt, speedKmh, speedAt, brake, beltDR, beltPS, beltRL, beltRR,
// occPS, doorDR, doorPS, remoteStart, seatDR, seatPS, seatMemDR, profile } (null while unheard; times are the
// monotonic ms they were heard at). Belts: 0 unbuckled, 1 buckled, 2 no seat fitted (car-tested on all four seats).
// beltRL/beltRR: rear-left (behind the driver) and rear-right (behind the passenger). occPS: the passenger occupancy
// field, 3 occupied, 0 empty, 4 no sensor. Seat switches (car-tested at visit 8): the driver's 0xb512 0x8017
// (StatusSeatAdjustmentDR) and the passenger's 0xb512 0x8015 (statusSeatAdjustmentPS) are 15 bytes with the same
// layout: byte 0 fore-aft (01 forward, 02 rearward), byte 1 height (01 up, 02 down), byte 2 backrest (01 forward,
// 02 back), byte 3 tilt (01 up, 02 down), byte 9 memory button (01 memory 1, 02 memory 2; driver only, the
// passenger has none); 00 at release; bytes 4-8 stayed 00; bytes 10-14 always 01 and ignored. seatDR / seatPS: true
// when held (any non-zero byte 0-3 or 9), false when released (bytes 4-8 all 00), null when unknown (a non-zero byte
// 4-8 alone) or unheard. seatMemDR: the driver's memory button from byte 9: 0 released, 1 memory 1, 2 memory 2,
// null while unheard or for any other value. profile: the active driver profile number from 0x100b 0x8004
// (car-tested at visits 7 and 8): one byte as heard (known numbers are 0-6 and 10, see knownProfile; 14 default,
// 15 none), null while unheard; an empty payload changes nothing.
//
// Edges (what the state machine reacts to): switched-off, switched-on (into ready to drive or driving from any
// other heard condition: a condition first heard as on is no edge; remote: true only while the remote start is
// heard active, D28, D39: unheard is not remote), buckled and unbuckled (a belt from heard unbuckled to buckled, or
// heard buckled to unbuckled: a belt first heard in either state, or going unknown, is no edge; seat: driver |
// passenger; D41: the driver's belt 0, then only unknown values (3, a bad CRC, or nothing heard), then 1 within
// LATE_BUCKLE_MS of the last 0 is a buckle too, with late: true; never with a 1 or a 2 heard after that 0),
// door-opened (a door heard open, after anything else; seat: driver | passenger), seat-switch-pressed (seat:
// driver | passenger; heard released to held; a first-heard held value is no edge, but the held level counts) and
// seat-memory-pressed (driver; button: 1 | 2; seatMemDR heard released to 1 or 2; a first-heard held memory is no
// edge).
// Remote start: the car's "remote start active" (statusEngineRunParkFunction, byte 5 of the park functions = 2);
// the condition stays standby during one.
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
// D41: a driver's belt 0 -> unknown -> 1 counts as a buckle within this long of the last 0 (visit 8's R: the belts
// went silent 18 s, came back all 3, then the driver 1)
const LATE_BUCKLE_MS = 30000;

// beltDRZeroAt: when the driver's belt was last heard 0 with only unknown values since (D41), else null.
function init() {
  return { cond: null, gear: null, gearAt: null, speedKmh: null, speedAt: null, brake: null, beltDR: null, beltPS: null,
    beltRL: null, beltRR: null, occPS: null, doorDR: null, doorPS: null, remoteStart: null, seatDR: null, seatPS: null,
    seatMemDR: null, beltDRZeroAt: null, profile: null };
}

function isOn(cond) { return cond === COND.READY || cond === COND.DRIVING; }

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
    // D4/D24: from ready-to-drive or driving to ending or residing; auto start/stop stays driving
    if ((prev === COND.READY || prev === COND.DRIVING) && (car.cond === COND.ENDING || car.cond === COND.RESIDING)) {
      edges.push({ type: 'switched-off' });
    }
    if (prev !== null && !isOn(prev) && isOn(car.cond)) edges.push({ type: 'switched-on', remote: car.remoteStart === true });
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
      edges.push({ type: 'buckled', seat: 'driver', late: true });   // D41
    }
    if (prevPS === BELT_UNBUCKLED && car.beltPS === BELT_BUCKLED) edges.push({ type: 'buckled', seat: 'passenger' });
    if (prevDR === BELT_BUCKLED && car.beltDR === BELT_UNBUCKLED) edges.push({ type: 'unbuckled', seat: 'driver' });
    if (prevPS === BELT_BUCKLED && car.beltPS === BELT_UNBUCKLED) edges.push({ type: 'unbuckled', seat: 'passenger' });
  } else if (ev.key === P.EV.door && b.length >= 3) {
    const prevDR = car.doorDR, prevPS = car.doorPS;
    car.doorDR = b[2] === 0 ? 'shut' : b[2] === 1 ? 'open' : null;
    car.doorPS = b[3] === undefined ? null : b[3] === 0 ? 'shut' : b[3] === 1 ? 'open' : null;
    if (prevDR !== 'open' && car.doorDR === 'open') edges.push({ type: 'door-opened', seat: 'driver' });
    if (prevPS !== 'open' && car.doorPS === 'open') edges.push({ type: 'door-opened', seat: 'passenger' });
  } else if (ev.key === P.EV.remote && b.length >= 6) {
    car.remoteStart = b[5] === REMOTE_START_ACTIVE;
  } else if (ev.key === P.EV.profile && b.length >= 1) {
    car.profile = b[0];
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

// Standing (spec D7, D15, D29): the last speed heard under 0.5 km/h (no age limit: the car sends nothing while it
// stands, after one final 0), and on an automatic gear P heard within GEAR_FRESH_MS. A car that has never reported
// P (a manual, or one that reports gears but never P) stands on the speed alone (D29: the parking brake is not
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

// A rear passenger behind the driver (spec D18, D26, D30): the rear-left belt heard buckled (1). Not heard (since
// the start or a wake, or a bad CRC), unbuckled (0), no seat fitted (2; workspace car-docs/vehicle-signals.md) or the
// undefined 3 is no rear passenger. One who isn't belted can't be seen (this car has no rear occupancy sensor).
function rearLeftBuckled(car) { return car.beltRL === BELT_BUCKLED; }
function rearRightBuckled(car) { return car.beltRR === BELT_BUCKLED; }

// The passenger's belt heard as exactly unbuckled / buckled now (a bad CRC or unknown value is neither). The core
// checks these levels when a passenger move would start or stop (review fix-17, A-D/C).
function passengerUnbuckled(car) { return car.beltPS === BELT_UNBUCKLED; }
function passengerBuckled(car) { return car.beltPS === BELT_BUCKLED; }

// The passenger seat occupied (exactly 3; not heard, 0 empty, any other value counts as empty, D35).
function passengerOccupied(car) { return car.occPS === 3; }

// A seat's switch heard held now, a level (also when first heard held): driver by default, or 'passenger'.
function seatHeld(car, seat) { return (seat === 'passenger' ? car.seatPS : car.seatDR) === true; }

// The driver's memory button heard held now: memory 1 or memory 2 (0xb512 0x8017 byte 9).
function memoryPressed(car) { return car.seatMemDR === 1 || car.seatMemDR === 2; }

// A driver profile number the car uses: the integers 0-6 and 10 (14 is the default profile, 15 none, and any other
// value, a non-integer or null while unheard is not known).
function knownProfile(v) { return typeof v === 'number' && v % 1 === 0 && ((v >= 0 && v <= 6) || v === 10); }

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
  rearLeftBuckled: rearLeftBuckled, rearRightBuckled: rearRightBuckled, passengerUnbuckled: passengerUnbuckled,
  passengerBuckled: passengerBuckled, passengerOccupied: passengerOccupied,
  seatHeld: seatHeld, memoryPressed: memoryPressed, knownProfile: knownProfile, switchText: switchText,
  COND: COND, GEAR_P: GEAR_P };
