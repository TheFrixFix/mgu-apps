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

module.exports = { rollerView, masterView, STATUS_TEXT, NO_SERVICE, MASTER_OFF_STILL_LOADED, MASTER_ON_NOT_LOADED };
