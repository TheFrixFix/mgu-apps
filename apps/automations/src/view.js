// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * What the pages show for a backend state (docs/automations-protocol.md).
 * Pure: state (or null while there is none) -> what a row shows.
 * A state without `master` (an older backend) counts as master on.
 *
 * Parts: masterView, rollerView (checkbox: { available, checked, status }),
 * accelView (drop-down: { available, selected }); easyExitView and
 * passengerEasyExitView (each seat's "Easy exit"), rearBlockView and
 * returnIfMovedView (each seat's own flag, via seatFlagView), exitPositionView
 * (a seat's exit position rows); withStatus (a status row's text).
 */

function masterOf(state) {
    const m = state && state.master;
    return m && typeof m.enabled === 'boolean' ? m : { enabled: true, hookLoaded: true, restartNeeded: false };
}

function masterView(state) {
    if (!state || !state.rollerRemap) {
        return { available: false, checked: false, status: NO_SERVICE };
    }
    const m = masterOf(state);
    let status = '';
    if (m.restartNeeded) {
        status = m.enabled ? MASTER_ON_NOT_LOADED : MASTER_OFF_STILL_LOADED;
    }
    return { available: true, checked: m.enabled, status: status };
}

const STATUS_TEXT = {
    off: '',
    starting: 'Starting…',
    active: '',
    'no-hook': 'Needs a head-unit restart',
    error: 'Not working',
    'master-off': 'Automations are off'
};

const MASTER_OFF_STILL_LOADED = 'Fully off after the next head-unit restart';
const MASTER_ON_NOT_LOADED = 'Takes effect after the next head-unit restart';

const NO_SERVICE = 'Automations service not running';

function rollerView(state) {
    const r = state && state.rollerRemap;
    if (!r || typeof r.enabled !== 'boolean') {
        return { available: false, checked: false, status: NO_SERVICE };
    }
    if (!masterOf(state).enabled || r.status === 'master-off') {
        return { available: false, checked: r.enabled, status: STATUS_TEXT['master-off'] };
    }
    const text = Object.prototype.hasOwnProperty.call(STATUS_TEXT, r.status) ? STATUS_TEXT[r.status] : '';
    return { available: true, checked: r.enabled, status: text };
}

/* The roller's volume acceleration, in the drop-down's item order (service
 * 0.1.2: Medium is the curve picked on the car at visit 5, Low a gentler one;
 * no High). */
const ACCEL_LEVELS = ['off', 'low', 'medium'];
const ACCEL_DEFAULT = 2;

/* The acceleration drop-down: usable whenever the roller checkbox is (its
 * choice is kept while the roller is off). A backend without the field is
 * an older one, and so is a level this app doesn't offer (an older service's
 * "high"): greyed. -> { available, selected (item index) } */
function accelView(state) {
    const r = state && state.rollerRemap;
    const i = r ? ACCEL_LEVELS.indexOf(r.acceleration) : -1;
    if (i < 0) {
        return { available: false, selected: ACCEL_DEFAULT };
    }
    return { available: rollerView(state).available, selected: i };
}

/* Easy exit (docs/automations-protocol.md, easyExit.status). */
const EASY_EXIT_TEXT = {
    off: '',
    starting: 'Starting…',
    error: 'Not working',
    ready: 'Ready',
    exiting: 'Moving out',
    out: 'Out',
    returning: 'Returning',
    blocked: 'Blocked',
    fault: 'Fault',
    comfort: 'Disabled: Comfort\'s easy exit is on',
    'master-off': 'Automations are off'
};
/* Comfort's easy exit on while ours is switched off: why switching it on is
 * refused (docs/automations-protocol.md, easyExit.status comfort). */
const COMFORT_ON_OFF = 'Comfort\'s easy exit is on';
/* A status's detail shown after its text (the rear passenger block). */
const EASY_EXIT_DETAIL = {
    blocked: { 'rear passenger': 'Blocked: rear passenger' },
    out: {
        'rear passenger': 'Out, stopped: rear passenger',
        'returns at the next standstill': 'Out, returns at the next standstill',
        'returns when the door shuts': 'Out, returns when the door shuts',
        'buckle again': 'Out: unbuckle and buckle to return'
    }
};
const NEEDS_NEWER_SERVICE = 'Needs a newer Automations service';

function exitStatusText(e) {
    const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    let text = has(EASY_EXIT_TEXT, e.status) ? EASY_EXIT_TEXT[e.status] : '';
    if (has(EASY_EXIT_DETAIL, e.status) && has(EASY_EXIT_DETAIL[e.status], e.detail)) {
        text = EASY_EXIT_DETAIL[e.status][e.detail];
    } else if (e.status === 'fault' && e.detail) {
        text = `Fault: ${e.detail}`;   /* the backend's reason, as it gives it */
    }
    if (!e.enabled) {
        text = e.status === 'comfort' ? COMFORT_ON_OFF : '';
    }
    return text;
}

/* The Driver seat page's "Easy exit" checkbox and its status. A backend
 * without easyExit is an older one: greyed, and says so. */
function easyExitView(state) {
    if (!state || !state.rollerRemap) {
        return { available: false, checked: false, status: NO_SERVICE };
    }
    const e = state.easyExit;
    if (!e || typeof e.enabled !== 'boolean') {
        return { available: false, checked: false, status: NEEDS_NEWER_SERVICE };
    }
    if (!masterOf(state).enabled || e.status === 'master-off') {
        return { available: false, checked: e.enabled, status: EASY_EXIT_TEXT['master-off'] };
    }
    return { available: true, checked: e.enabled, status: exitStatusText(e) };
}

/* The Passenger seat page's "Easy exit" checkbox and its status: a backend without the
 * nested easyExit.passenger part is an older one: greyed, and says so. */
function passengerEasyExitView(state) {
    if (!state || !state.rollerRemap) {
        return { available: false, checked: false, status: NO_SERVICE };
    }
    const e = state.easyExit;
    const p = e && e.passenger;
    if (!p || typeof p.enabled !== 'boolean' || typeof p.status !== 'string') {
        return { available: false, checked: false, status: NEEDS_NEWER_SERVICE };
    }
    if (!masterOf(state).enabled || p.status === 'master-off') {
        return { available: false, checked: p.enabled, status: EASY_EXIT_TEXT['master-off'] };
    }
    return { available: true, checked: p.enabled, status: exitStatusText(p) };
}

/* A seat's own easy exit flag (rearBlock, returnIfMoved): the driver's is
 * easyExit's, the passenger's easyExit.passenger's. Usable with that seat's
 * "Easy exit" row; greyed when the backend doesn't report it for that seat
 * (older), then showing the value it uses (the shared one), ticked if none.
 * -> { available, checked } */
function seatFlagView(state, key, seat) {
    const e = state && state.easyExit;
    const driverKnown = !!e && typeof e[key] === 'boolean';
    const driverValue = driverKnown ? e[key] : true;
    if (seat === 'passenger') {
        const p = e && e.passenger;
        const known = !!p && typeof p[key] === 'boolean';
        return { available: known && passengerEasyExitView(state).available, checked: known ? p[key] : driverValue };
    }
    return { available: driverKnown && easyExitView(state).available, checked: driverValue };
}

/* "Disabled with rear passengers" (rearBlock) of seat 'driver' (default) or 'passenger'. -> { available, checked } */
function rearBlockView(state, seat) {
    return seatFlagView(state, 'rearBlock', seat);
}

/* "Return even if the seat was moved" (returnIfMoved) of seat 'driver' (default) or 'passenger'. -> { available, checked } */
function returnIfMovedView(state, seat) {
    return seatFlagView(state, 'returnIfMoved', seat);
}

/* A row with its status after it, as a full-width page shows it: "Easy exit · Ready", or the label alone. */
function withStatus(label, status) {
    return status ? `${label} · ${status}` : label;
}

/* The exit position rows (docs/automations-protocol.md, easyExit.exitMode ...),
 * in the drop-downs' item order. */
const EXIT_MODES = ['fixed', 'automatic'];
const MOVE_BACKS = ['little', 'medium', 'max'];
const NO_EXIT_POSITION = 'No exit position saved';

/* -> { mode: {available, selected}, save: {available, visible}, saved: {visible, text},
 *      allAxes: {available, checked, visible}, moveBack: {available, selected} }
 * Fixed: Save current position, its line and Save all axes usable; Automatic:
 * Seat moves back, and those three rows hidden (also while the drop-down shows
 * Automatic for want of a state). Everything greyed while that seat's row is (no backend,
 * master off, or an older backend without the passenger part) or the backend
 * has no exit position settings (older). seat: 'driver' (default) or
 * 'passenger'. saveError: why the last save was refused, or '' */
function exitPositionView(state, saveError, seat) {
    const e = state && state.easyExit;
    const which = seat === 'passenger' ? 'passenger' : 'driver';
    const s = which === 'passenger' ? (e && e.passenger) : e;
    const known = !!s && EXIT_MODES.indexOf(s.exitMode) >= 0 && MOVE_BACKS.indexOf(s.moveBack) >= 0;
    const on = known && (which === 'passenger' ? passengerEasyExitView(state).available : easyExitView(state).available);
    const fixed = known && s.exitMode === 'fixed';
    let text = '';
    if (fixed) {
        if (saveError) {
            text = `Not saved: ${saveError}`;
        } else if (!s.exitPosition) {
            text = NO_EXIT_POSITION;
        } else {
            text = `Exit position saved: ${Object.keys(s.exitPosition).length > 2 ? 'all axes' : 'fore-aft and height'}`;
        }
    }
    return {
        mode: { available: on, selected: known ? EXIT_MODES.indexOf(s.exitMode) : 1 },
        save: { available: on && fixed, visible: fixed },
        saved: { visible: on && fixed, text: on && fixed ? text : '' },
        allAxes: { available: on && fixed, checked: known && s.saveAllAxes === true, visible: fixed },
        moveBack: { available: on && !fixed, selected: known ? MOVE_BACKS.indexOf(s.moveBack) : 1 }
    };
}

module.exports = { withStatus, returnIfMovedView, rearBlockView, exitPositionView, EXIT_MODES, MOVE_BACKS, NO_EXIT_POSITION, easyExitView, passengerEasyExitView, EASY_EXIT_TEXT, NEEDS_NEWER_SERVICE, rollerView, masterView, accelView, ACCEL_LEVELS, STATUS_TEXT, NO_SERVICE, MASTER_OFF_STILL_LOADED, MASTER_ON_NOT_LOADED };
