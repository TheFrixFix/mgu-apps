// SPDX-License-Identifier: GPL-3.0-or-later
// Easy exit: the car's signals, decoded from the helper's event lines into what the state machine needs. Pure.
// Layouts from the workspace car-docs/vehicle-signals.md (car-tested). Node 8 compatible.
//
// The car part of the core's state: { cond, gear, gearAt, speedKmh, speedAt, brake } (null while unheard; times are
// the monotonic ms they were heard at).
'use strict';

const P = require('./protocol');

// VehicleCondition, byte 5 (byte 0 usually repeats it, but a standby sample had 00 there).
const COND = { READY: 0x08, DRIVING: 0x0a, ENDING: 0x0c, RESIDING: 0x05, STANDBY: 0x03 };
const GEAR_P = 3;
const STANDING_KMH = 0.5;

function init() { return { cond: null, gear: null, gearAt: null, speedKmh: null, speedAt: null, brake: null }; }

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
  } else if (ev.key === P.EV.gear && b.length >= 1) {
    car.gear = b[0];
    car.gearAt = now;
  } else if (ev.key === P.EV.speed && b.length >= 2) {
    const raw = (b[0] << 8) | b[1];
    car.speedKmh = raw === 0xffff ? null : raw / 64;
    car.speedAt = now;
  } else if (ev.key === P.EV.brake && b.length >= 1) {
    car.brake = b[0];
  }
  return edges;
}

// Standing, the simple form (ticket 04 adds freshness, the manual rule and sleeps): gear P and the last speed
// heard under 0.5 km/h. Unheard means not standing.
function standing(car) {
  return car.gear === GEAR_P && car.speedKmh !== null && car.speedKmh < STANDING_KMH;
}

module.exports = { init: init, onEvent: onEvent, standing: standing, COND: COND, GEAR_P: GEAR_P };
