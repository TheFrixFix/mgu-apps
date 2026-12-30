// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';
/**
 * What the pages show for a backend state (docs/automations-protocol.md).
 * Pure: state (or null while there is none) -> what a row shows.
 * A state without `master` (an older backend) counts as master on.
 *
 * Two layouts read the same views: a full-width page shows a status row's
 * long `status` in the row itself; a half-width page shows its `short` word
 * there and its `live` text ({ text, bad } or null) in the row's pane, above
 * the row's fixed help (HELP, joined by paneText).
 *
 * Parts: masterView, rollerView (checkbox: { available, checked, status,
 * short, live }), stepsView (the nine step modes: { available, selected }),
 * stepsEntryView (the wheel page's "Roller steps" row), pressMutesView (a
 * checkbox with a status, as rollerView);
 * easyExitView and passengerEasyExitView (each seat's "Easy exit", via
 * seatExitView and exitLive), rearBlockView and returnIfMovedView (each
 * seat's own flag, via seatFlagView), exitPositionView (a seat's exit
 * position rows); withStatus (a status row's text), paneText (a pane's
 * text); HELP (each row's help), LONG_LABELS (the full-width labels).
 */

/* Each focusable row's help, shown in its pane at half width; a line starting "• " is a bullet.
 * The main page's entry rows have none: their pane shows the page they open. */
const HELP = {
    master: 'Turns all automations on or off.\nSettings are kept.',
    mode: '• Fixed: moves to your saved exit position.\n• Automatic: slides back by the configured distance.',
    save: 'Saves the current seat position as the exit position. Only used with Fixed.',
    allAxes: 'Saves the backrest and seat angles in addition to fore-aft and height.',
    moveBack: 'How far the seat slides back with Automatic.',
    rearBlock: 'When on, easy exit isn\'t triggered while a rear passenger is detected.',
    returnIfMoved: {
        driver: '• On: the seat returns even if it was moved while in exit position.\n' +
            '• Off: the seat doesn\'t return if it was moved while in exit position.\n• A profile change cancels it.',
        passenger: '• On: the seat returns even if it was moved while in exit position.\n' +
            '• Off: the seat doesn\'t return if it was moved while in exit position.'
    },
    roller: 'Remaps the roller on the right side of the steering wheel to change the volume instead of scrolling lists.\n' +
        'Needs a head-unit restart: hold the volume knob for 30 s after enabling.',
    stepsEntry: 'How a roller click becomes volume steps: pick one of nine ways on the next page, each with its own help.',
    /* The nine step modes' help, in STEPS order. */
    stepModes: [
        'One volume step per click at any speed, like the volume knob.',
        'One step per click; a fast turn takes 2 per click, at most 2 up or 3 down at once.',
        'One step per click; a fast turn takes 2 per click, at most 3 up or 4 down at once.',
        'Two volume steps per click at any speed, about a short press of the volume buttons.',
        'Two steps per click; a fast turn takes 3 per click, at most 3 up or 4 down at once.',
        'A click after a pause of 250 ms or a change of direction is 1 step, like a tap on the volume buttons; the others 2 each, like holding them.',
        'A click after a pause of 400 ms or a change of direction is 1 step, like a tap on the volume buttons; the others 2 each, like holding them.',
        'A click after a pause of 600 ms or a change of direction is 1 step, like a tap on the volume buttons; the others 2 each, like holding them.',
        'Clicks give 1, 2, 1, 2 … steps: 3 for 2 clicks. A turn starts with 1 after a pause of 0.3 s or a change of direction.'
    ],
    press: 'Remap a press of the roller to mute/unmute audio. Same as pressing the volume knob. Roller will no longer select in the instrument cluster\'s lists.'
};

/* A half-width row's label -> its full-width label (the rows whose label differs). */
const LONG_LABELS = {
    'Save as exit position': 'Save current position as exit position',
    'Not with rear passengers': 'Disabled with rear passengers',
    'Return even if moved': 'Return even if the seat was moved',
    'Roller for volume': 'Roller controls volume'
};

/* A pane's text: the live text (marked "! " when bad) above the help. */
function paneText(live, help) {
    const parts = [];
    if (live) {
        parts.push(`${live.bad ? '! ' : ''}${live.text}`);
    }
    if (help) {
        parts.push(help);
    }
    return parts.join('\n');
}

const live = (text) => ({ text, bad: false });
const badLive = (text) => ({ text, bad: true });
const NO_SERVICE_LIVE = 'The Automations service isn\'t running. Install it from the Store, then restart.';
const MASTER_OFF_LIVE = 'Automations are off.';

function masterOf(state) {
    const m = state && state.master;
    return m && typeof m.enabled === 'boolean' ? m : { enabled: true, hookLoaded: true, restartNeeded: false };
}

function masterView(state) {
    if (!state || !state.rollerRemap) {
        return { available: false, checked: false, status: NO_SERVICE, live: badLive(NO_SERVICE_LIVE) };
    }
    const m = masterOf(state);
    let status = '';
    let pane = null;
    if (m.restartNeeded) {
        status = m.enabled ? MASTER_ON_NOT_LOADED : MASTER_OFF_STILL_LOADED;
        pane = live(m.enabled ? 'The roller remap starts after the next head-unit restart.' : 'The roller remap stops fully after the next head-unit restart.');
    }
    return { available: true, checked: m.enabled, status: status, live: pane };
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
const NO_SERVICE_SHORT = 'No service';
const OFF_SHORT = 'Off';

/* The roller's short word at half width, shown only while it is ticked. */
const ROLLER_SHORT = { active: 'On', starting: 'Starting…', 'no-hook': 'Restart', error: 'Not working' };
/* The roller's live text in its pane, by status, while it is ticked. */
const ROLLER_LIVE = {
    'no-hook': badLive('Restart the head unit to start the roller remap.'),
    error: badLive('The roller helper failed. A head-unit restart may help.')
};

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function rollerView(state) {
    const r = state && state.rollerRemap;
    if (!r || typeof r.enabled !== 'boolean') {
        return { available: false, checked: false, status: NO_SERVICE, short: NO_SERVICE_SHORT, live: badLive(NO_SERVICE_LIVE) };
    }
    if (!masterOf(state).enabled || r.status === 'master-off') {
        return { available: false, checked: r.enabled, status: STATUS_TEXT['master-off'], short: OFF_SHORT, live: live(MASTER_OFF_LIVE) };
    }
    const text = own(STATUS_TEXT, r.status) ? STATUS_TEXT[r.status] : '';
    const ticked = r.enabled === true;
    return { available: true, checked: r.enabled, status: text,
        short: ticked && own(ROLLER_SHORT, r.status) ? ROLLER_SHORT[r.status] : '',
        live: ticked && own(ROLLER_LIVE, r.status) ? ROLLER_LIVE[r.status] : null };
}

/* The roller's step modes, in the Roller steps page's row order. */
const STEPS = ['1', '1-low', '1-medium', '2', '2-accel', 'button-250', 'button-400', 'button-600', '1.5'];
const STEPS_DEFAULT = 1;
/* A mode's short form after "Roller steps ·" in the wheel page's row. */
const STEP_SHORT = ['1 step', '1 step, Low', '1 step, Medium', '2 steps', '2 steps, accel.',
    'Button 250 ms', 'Button 400 ms', 'Button 600 ms', '1.5 steps'];

/* The steps' choices: usable whenever the roller checkbox is and the mode is
 * known (its choice is kept while the roller is off). A backend without the
 * field is an older one, and so is a mode this app doesn't offer: greyed,
 * showing the default. -> { available, selected (row index) } */
function stepsView(state) {
    const r = state && state.rollerRemap;
    const i = r ? STEPS.indexOf(r.steps) : -1;
    if (i < 0) {
        return { available: false, selected: STEPS_DEFAULT };
    }
    return { available: rollerView(state).available, selected: i };
}

/* The wheel page's "Roller steps" row: its short pick after a "·", or the
 * label alone without a known steps; usable with the steps choices. */
function stepsEntryView(state) {
    const r = state && state.rollerRemap;
    const i = r ? STEPS.indexOf(r.steps) : -1;
    let pane = null;
    if (!r || typeof r.enabled !== 'boolean') {
        pane = badLive(NO_SERVICE_LIVE);
    } else if (!masterOf(state).enabled || r.status === 'master-off') {
        pane = live(MASTER_OFF_LIVE);
    }
    const short = i >= 0 ? STEP_SHORT[i] : '';
    return { available: stepsView(state).available, short, status: short, live: pane };
}

const PRESS_NO_HOOK_LIVE = badLive('Update "Automations: roller hook" in the Store, then restart the head unit.');

/* "Roller press mutes": usable only while the roller remap is on (it mutes
 * only with it), its tick kept meanwhile; greyed and unticked with a backend
 * without the field (older). Ticked with a loaded hook that doesn't take the
 * press yet, it says so. */
function pressMutesView(state) {
    const r = state && state.rollerRemap;
    if (!r || typeof r.pressMutes !== 'boolean') {
        return { available: false, checked: false, status: '', short: '', live: null };
    }
    const available = rollerView(state).available && r.enabled;
    const waits = available && r.pressMutes && r.pressSupported === false;
    return { available, checked: r.pressMutes, status: waits ? STATUS_TEXT['no-hook'] : '', short: waits ? ROLLER_SHORT['no-hook'] : '',
        live: waits ? PRESS_NO_HOOK_LIVE : null };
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
    comfort: 'Disabled: IterioDev Comfort\'s easy exit is on',
    'master-off': 'Automations are off'
};
/* Comfort's easy exit on while ours is switched off: why switching it on is
 * refused (docs/automations-protocol.md, easyExit.status comfort). */
const COMFORT_ON_OFF = 'IterioDev Comfort\'s easy exit is on';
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

/* A seat's short word at half width, by status while ticked; unticked and master off show OFF_SHORT. */
const EXIT_SHORT = { starting: 'Starting…', error: 'Not working', ready: 'Ready', exiting: 'Moving out', out: 'Out',
    returning: 'Returning', blocked: 'Blocked', fault: 'Fault', comfort: 'Disabled' };
const COMFORT_LIVE = badLive('IterioDev Comfort\'s easy exit (Seats app) is on. Switch it off there.');
/* A seat's live text in its pane while ticked: by status, then by the out detail; seat-specific where it has a seat key. */
const EXIT_LIVE = {
    ready: {
        driver: live('• Moves back when you switch off.\n• Returns when you buckle up or switch on.'),
        passenger: live('• Moves back when the passenger unbuckles at a standstill.\n• Returns when they buckle up with the door shut.')
    },
    exiting: live('The seat switch stops it.'),
    returning: live('The seat switch or opening the door stops it.'),
    blocked: badLive('Rear passenger detected. Untick "Not with rear passengers" to move anyway.'),
    fault: badLive('The seat failed to move three times. Clears at the next switch-on.'),
    comfort: COMFORT_LIVE,
    error: badLive('The service reported an error. A head-unit restart may help.')
};
const OUT_LIVE = {
    'returns when the door shuts': live('Returns when the door shuts.'),
    'returns at the next standstill': live('Returns at the next standstill.'),
    'rear passenger': {
        driver: live('Stopped: a rear passenger was detected. Returns when you buckle up or switch on.'),
        passenger: live('Stopped: a rear passenger was detected. Returns when the passenger buckles up.')
    },
    'buckle again': live('Unbuckle and buckle again to return.')
};

/* A seat's (its part of easyExit, usable) live text: { text, bad } or null. */
function exitLive(s, seat) {
    if (!s.enabled) {
        return s.status === 'comfort' ? COMFORT_LIVE : live('Tick to enable easy exit on this seat.');
    }
    let l = null;
    if (s.status === 'out') {
        l = own(OUT_LIVE, s.detail) ? OUT_LIVE[s.detail] : null;
    } else if (own(EXIT_LIVE, s.status)) {
        l = EXIT_LIVE[s.status];
    }
    return l && !l.text ? l[seat] : l;
}

/* A seat page's "Easy exit" checkbox and its status; seat 'driver' or 'passenger'. A backend without that
 * seat's part (easyExit, or its nested passenger part) is an older one: greyed, and says so. */
function seatExitView(state, seat) {
    if (!state || !state.rollerRemap) {
        return { available: false, checked: false, status: NO_SERVICE, short: NO_SERVICE_SHORT, live: badLive(NO_SERVICE_LIVE) };
    }
    const e = state.easyExit;
    const s = seat === 'passenger' ? e && e.passenger : e;
    if (!s || typeof s.enabled !== 'boolean' || (seat === 'passenger' && typeof s.status !== 'string')) {
        return { available: false, checked: false, status: NEEDS_NEWER_SERVICE, short: '', live: badLive(`${NEEDS_NEWER_SERVICE}.`) };
    }
    if (!masterOf(state).enabled || s.status === 'master-off') {
        return { available: false, checked: s.enabled, status: EASY_EXIT_TEXT['master-off'], short: OFF_SHORT, live: live(MASTER_OFF_LIVE) };
    }
    const short = !s.enabled ? OFF_SHORT : (own(EXIT_SHORT, s.status) ? EXIT_SHORT[s.status] : '');
    return { available: true, checked: s.enabled, status: exitStatusText(s), short, live: exitLive(s, seat) };
}

/* The Driver seat page's "Easy exit" checkbox and its status. */
function easyExitView(state) {
    return seatExitView(state, 'driver');
}

/* The Passenger seat page's "Easy exit" checkbox and its status. */
function passengerEasyExitView(state) {
    return seatExitView(state, 'passenger');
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
 * in their lists' item order. */
const EXIT_MODES = ['fixed', 'automatic'];
const MOVE_BACKS = ['little', 'medium', 'max'];
const NO_EXIT_POSITION = 'No exit position saved';

/* -> { mode: {available, selected}, save: {available, visible}, saved: {visible, text, live},
 *      allAxes: {available, checked, visible}, moveBack: {available, selected, visible} }
 * Fixed: Save current position, its line and Save all axes usable, Auto move
 * distance hidden; Automatic: the other way round (also while Exit position shows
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
    let pane = null;
    if (fixed) {
        if (saveError) {
            text = `Not saved: ${saveError}`;
            pane = live(`${text}.`);
        } else if (!s.exitPosition) {
            text = NO_EXIT_POSITION;
            pane = live('Nothing saved yet: save a position to use Fixed.');
        } else {
            const what = Object.keys(s.exitPosition).length > 2 ? 'all axes' : 'fore-aft and height';
            text = `Exit position saved: ${what}`;
            pane = live(`Saved: ${what}.`);
        }
    }
    return {
        mode: { available: on, selected: known ? EXIT_MODES.indexOf(s.exitMode) : 1 },
        save: { available: on && fixed, visible: fixed },
        saved: { visible: on && fixed, text: on && fixed ? text : '', live: on && fixed ? pane : null },
        allAxes: { available: on && fixed, checked: known && s.saveAllAxes === true, visible: fixed },
        moveBack: { available: on && !fixed, selected: known ? MOVE_BACKS.indexOf(s.moveBack) : 1, visible: !fixed }
    };
}

module.exports = { HELP, LONG_LABELS, paneText, withStatus, returnIfMovedView, rearBlockView, exitPositionView, EXIT_MODES, MOVE_BACKS, NO_EXIT_POSITION, easyExitView, passengerEasyExitView, EASY_EXIT_TEXT, NEEDS_NEWER_SERVICE, rollerView, masterView, stepsView, stepsEntryView, pressMutesView, STEPS, STEPS_DEFAULT, STEP_SHORT, STATUS_TEXT, NO_SERVICE, MASTER_OFF_STILL_LOADED, MASTER_ON_NOT_LOADED };
