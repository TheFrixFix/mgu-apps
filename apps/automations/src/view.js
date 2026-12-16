// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * What the page shows for a backend state (docs/automations-protocol.md).
 * Pure: state (or null while there is none) -> { available, checked, status }.
 * A state without `master` (an older backend) counts as master on.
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
    out: { 'rear passenger': 'Out, stopped: rear passenger', 'returns at the next standstill': 'Out, returns at the next standstill' }
};
const NEEDS_NEWER_SERVICE = 'Needs a newer Automations service';

/* The Easy exit page's "Driver seat" checkbox and its status line. A backend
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
    return { available: true, checked: e.enabled, status: text };
}

/* "Disabled with rear passengers" (easyExit.rearBlock): usable with the
 * "Driver seat" row; greyed for a backend without it (older).
 * -> { available, checked } */
function rearBlockView(state) {
    const e = state && state.easyExit;
    const known = !!e && typeof e.rearBlock === 'boolean';
    return { available: known && easyExitView(state).available, checked: known ? e.rearBlock : true };
}

/* "Return even if the seat was moved" (easyExit.returnIfMoved): usable with
 * the "Driver seat" row; greyed for a backend without it (older).
 * -> { available, checked } */
function returnIfMovedView(state) {
    const e = state && state.easyExit;
    const known = !!e && typeof e.returnIfMoved === 'boolean';
    return { available: known && easyExitView(state).available, checked: known ? e.returnIfMoved : true };
}

/* The exit position rows (docs/automations-protocol.md, easyExit.exitMode ...),
 * in the drop-downs' item order. */
const EXIT_MODES = ['fixed', 'automatic'];
const MOVE_BACKS = ['little', 'medium', 'max'];
const NO_EXIT_POSITION = 'No exit position saved';

/* -> { mode: {available, selected}, save: {available}, saved: {visible, text},
 *      allAxes: {available, checked}, moveBack: {available, selected} }
 * Fixed: Save current position, its line and Save all axes usable; Automatic:
 * Seat moves back. Everything greyed while the Driver seat row is (no
 * backend, master off) or the backend has no exit position settings (older).
 * saveError: why the last save was refused, or '' */
function exitPositionView(state, saveError) {
    const e = state && state.easyExit;
    const known = !!e && EXIT_MODES.indexOf(e.exitMode) >= 0 && MOVE_BACKS.indexOf(e.moveBack) >= 0;
    const on = known && easyExitView(state).available;
    const fixed = known && e.exitMode === 'fixed';
    let text = '';
    if (fixed) {
        if (saveError) {
            text = `Not saved: ${saveError}`;
        } else if (!e.exitPosition) {
            text = NO_EXIT_POSITION;
        } else {
            text = `Exit position saved: ${Object.keys(e.exitPosition).length > 2 ? 'all axes' : 'fore-aft and height'}`;
        }
    }
    return {
        mode: { available: on, selected: known ? EXIT_MODES.indexOf(e.exitMode) : 1 },
        save: { available: on && fixed },
        saved: { visible: on && fixed, text: on && fixed ? text : '' },
        allAxes: { available: on && fixed, checked: known && e.saveAllAxes === true },
        moveBack: { available: on && !fixed, selected: known ? MOVE_BACKS.indexOf(e.moveBack) : 1 }
    };
}

module.exports = { returnIfMovedView, rearBlockView, exitPositionView, EXIT_MODES, MOVE_BACKS, NO_EXIT_POSITION, easyExitView, EASY_EXIT_TEXT, NEEDS_NEWER_SERVICE, rollerView, masterView, accelView, ACCEL_LEVELS, STATUS_TEXT, NO_SERVICE, MASTER_OFF_STILL_LOADED, MASTER_ON_NOT_LOADED };
