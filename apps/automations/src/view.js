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
    'master-off': 'Automations are off'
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
    const text = Object.prototype.hasOwnProperty.call(EASY_EXIT_TEXT, e.status) ? EASY_EXIT_TEXT[e.status] : '';
    return { available: true, checked: e.enabled, status: e.enabled ? text : '' };
}

module.exports = { easyExitView, EASY_EXIT_TEXT, NEEDS_NEWER_SERVICE, rollerView, masterView, accelView, ACCEL_LEVELS, STATUS_TEXT, NO_SERVICE, MASTER_OFF_STILL_LOADED, MASTER_ON_NOT_LOADED };
