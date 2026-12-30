// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: the rollerRemap feature module (the interface: lib/backend.js). The steering-wheel roller
// steps the volume like the center-console knob, through roller-remap-helper (native/automations/), with the
// acceleration level and the steps per click the user picked, and with pressMutes on its press mutes (passed as
// --accel, --double and --mute at start, changed live over the helper's stdin). Its log (opts.logFile, roller.log,
// a DecisionLog bounded at LOG_MAX_BYTES) keeps the helper's guard lines and its start, stop and backoff
// (logHelper), so they outlive the journal.
// Node 8 compatible.
'use strict';

const EventEmitter = require('events');
const HelperRunner = require('./helper').HelperRunner;
const DecisionLog = require('./easy-exit/decision-log').DecisionLog;
const settingsLib = require('./settings');

const NAME = 'rollerRemap';
const LOG_MAX_BYTES = 64 * 1024;
// the guard's lines, as the helper writes them (prefixed with its name)
const GUARD_LINE = /^(roller-remap-helper: )?turn (ignored|limited): /;
// acceleration: the roller's volume acceleration (native/automations/src/accel.h), one of LEVELS.
// Settings version 2 (service 0.1.2, 2026-12-14): the levels were renamed. Version 1's 'low' (the level the user
// picked on the car at visit 5) is now 'medium', 'high' and version 1's 'medium' are gone, and a new, gentler
// 'low' was added.
const LEVELS = ['off', 'low', 'medium'];
const LEVELS_SINCE = 2;
// Medium: the curve the user picked on the car (visit 5, 2026-12-14, then called Low).
const DEFAULT_ACCELERATION = 'medium';
// Off on a fresh install: the Automations app switches it (it opens since app 0.1.5). Service 0.1.1 defaulted to
// on while the app could not open, so a version-1 file without "enabled" keeps it on (below).
const DEFAULT_ENABLED = false;
// Version 1 levels -> version 2: every level but off becomes medium, so the user keeps the feel they picked
// (version 1 low is version 2 medium) and high, which is gone, steps down to it.
const V1_LEVELS = { off: 'off', low: 'medium', medium: 'medium', high: 'medium' };

function loadSettings(raw, fileVersion) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const v1 = !(fileVersion >= LEVELS_SINCE);
  if (v1 && Object.prototype.hasOwnProperty.call(V1_LEVELS, r.acceleration)) r.acceleration = V1_LEVELS[r.acceleration];
  // missing: the default, but a version-1 file was written by a service that defaulted to on (0.1.1), and an
  // update must not switch the user's remap off; otherwise only a real true is on
  if (r.enabled === undefined) r.enabled = v1 ? true : DEFAULT_ENABLED;
  else r.enabled = r.enabled === true;
  // files from before acceleration, or with a level this version doesn't know: the default
  if (LEVELS.indexOf(r.acceleration) < 0) r.acceleration = DEFAULT_ACCELERATION;
  // two volume steps per click: only a real true is on
  r.doubleSteps = r.doubleSteps === true;
  // the press as a mute: likewise
  r.pressMutes = r.pressMutes === true;
  return r;
}

function parseSet(msg) {
  const why = settingsLib.notOneOf(msg, 'acceleration', LEVELS) || settingsLib.notBoolean(msg, 'doubleSteps') ||
    settingsLib.notBoolean(msg, 'pressMutes');
  if (why) return { error: why };
  const patch = {};
  if (msg.acceleration !== undefined) patch.acceleration = msg.acceleration;
  if (msg.doubleSteps !== undefined) patch.doubleSteps = msg.doubleSteps;
  if (msg.pressMutes !== undefined) patch.pressMutes = msg.pressMutes;
  return { patch: patch };
}

// Writes the helper's guard lines and its phases (starting, stopped, backoff) to log.
function logHelper(helper, log) {
  helper.on('up', () => log.write('helper: starting (pid ' + ((helper.child && helper.child.pid) || '?') + ')'));
  helper.on('stopped', (why) => log.write('helper: stopped (' + why + ')'));
  helper.on('backoff', (reason, delay, failures) => log.write('helper: backoff (' + reason + '; restart in ' + delay +
    ' ms, failure ' + failures + ')'));
  helper.on('line', (line) => { if (GUARD_LINE.test(line)) log.write(line); });
}

// opts: { helper (path), env (the helper's environment), hook (lib/hook.js HookWatcher), timing, log,
//   logFile (roller.log; none: no log) }
function createRollerRemap(opts) {
  const f = new EventEmitter();
  let accel = DEFAULT_ACCELERATION;   // the level the next start gets
  let doubleSteps = false;            // ... its steps per click
  let pressMutes = false;             // ... and whether the press mutes
  // each start gets the current settings; a change while it runs goes over its stdin (apply)
  const helper = new HelperRunner({ cmd: opts.helper,
    args: () => ['--accel', accel, '--control-stdin'].concat(doubleSteps ? ['--double'] : [],
      pressMutes ? ['--mute'] : []), env: opts.env,
    log: opts.log, timing: opts.timing });
  helper.on('change', () => f.emit('change'));
  if (opts.logFile) {
    logHelper(helper, new DecisionLog({ file: opts.logFile, maxBytes: LOG_MAX_BYTES, log: opts.log,
      name: 'roller log' }));
  }

  function status(section) {
    if (!section.enabled) return { status: 'off', detail: '' };
    if (!opts.hook.loaded) return { status: 'no-hook', detail: opts.hook.detail };
    if (helper.failing) return { status: 'error', detail: helper.lastError };
    if (helper.phase === 'active') return { status: 'active', detail: '' };
    return { status: 'starting', detail: helper.lastError };
  }

  f.name = NAME;
  f.loadSettings = loadSettings;
  f.parseSet = parseSet;
  f.state = (section) => {
    const s = status(section);
    return { enabled: section.enabled, status: s.status, detail: s.detail, acceleration: section.acceleration,
      accelerationApplied: helper.acceleration, doubleSteps: section.doubleSteps, pressMutes: section.pressMutes,
      pressSupported: opts.hook.pressSupported };
  };
  f.apply = (section, prev) => {
    accel = section.acceleration;
    doubleSteps = section.doubleSteps;
    pressMutes = section.pressMutes;
    if (prev && prev.acceleration !== section.acceleration) helper.send('accel ' + section.acceleration);
    if (prev && prev.doubleSteps !== section.doubleSteps) helper.send('double ' + (section.doubleSteps ? 'on' : 'off'));
    if (prev && prev.pressMutes !== section.pressMutes) helper.send('mute ' + (section.pressMutes ? 'on' : 'off'));
    if (section.enabled) helper.start();
    else helper.stop();
  };
  f.stop = (cb) => helper.stop(cb);
  return f;
}

module.exports = { createRollerRemap: createRollerRemap, LEVELS: LEVELS, DEFAULT_ACCELERATION: DEFAULT_ACCELERATION,
  DEFAULT_ENABLED: DEFAULT_ENABLED };
