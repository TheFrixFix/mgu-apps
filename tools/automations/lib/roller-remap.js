// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: the rollerRemap feature module (the interface: lib/backend.js). The steering-wheel roller
// steps the volume like the center-console knob, through roller-remap-helper (native/automations/), with the
// step mode the user picked, and with pressMutes on its press mutes (passed as --steps and --mute at start,
// changed live over the helper's stdin). Its log (opts.logFile, roller.log,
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
// steps: the roller's step mode (native/automations/src/accel.h), one of STEPS.
const STEPS = ['1', '1-low', '1-medium', '2', '2-accel', 'button-250', 'button-400', 'button-600', '1.5'];
const DEFAULT_STEPS = '1-low';
// Off on a fresh install: the Automations app switches it (it opens since app 0.1.5). Service 0.1.1 defaulted to
// on while the app could not open, so a version-1 file without "enabled" keeps it on (below).
const DEFAULT_ENABLED = false;
// Settings version 2: a missing "enabled" reads as off; version 1 (service 0.1.1) defaulted to on.
const ENABLED_SINCE = 2;

function loadSettings(raw, fileVersion) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const v1 = !(fileVersion >= ENABLED_SINCE);
  // missing: the default, but a version-1 file was written by a service that defaulted to on (0.1.1), and an
  // update must not switch the user's remap off; otherwise only a real true is on
  if (r.enabled === undefined) r.enabled = v1 ? true : DEFAULT_ENABLED;
  else r.enabled = r.enabled === true;
  // the old acceleration and double-steps fields are gone; files from before step mode, or with an unknown mode,
  // start on the default
  delete r.acceleration;
  delete r.doubleSteps;
  if (STEPS.indexOf(r.steps) < 0) r.steps = DEFAULT_STEPS;
  // the press as a mute: only a real true is on
  r.pressMutes = r.pressMutes === true;
  return r;
}

function parseSet(msg) {
  const why = settingsLib.notOneOf(msg, 'steps', STEPS) || settingsLib.notBoolean(msg, 'pressMutes');
  if (why) return { error: why };
  const patch = {};
  if (msg.steps !== undefined) patch.steps = msg.steps;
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
  let steps = DEFAULT_STEPS;   // the step mode the next start gets
  let pressMutes = false;     // whether the press mutes
  // each start gets the current settings; a change while it runs goes over its stdin (apply)
  const helper = new HelperRunner({ cmd: opts.helper,
    args: () => ['--steps', steps, '--control-stdin'].concat(pressMutes ? ['--mute'] : []), env: opts.env,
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
    return { enabled: section.enabled, status: s.status, detail: s.detail, steps: section.steps,
      stepsApplied: helper.steps, pressMutes: section.pressMutes, pressSupported: opts.hook.pressSupported };
  };
  f.apply = (section, prev) => {
    steps = section.steps;
    pressMutes = section.pressMutes;
    if (prev && prev.steps !== section.steps) helper.send('steps ' + section.steps);
    if (prev && prev.pressMutes !== section.pressMutes) helper.send('mute ' + (section.pressMutes ? 'on' : 'off'));
    if (section.enabled) helper.start();
    else helper.stop();
  };
  f.stop = (cb) => helper.stop(cb);
  return f;
}

module.exports = { createRollerRemap: createRollerRemap, STEPS: STEPS, DEFAULT_STEPS: DEFAULT_STEPS,
  DEFAULT_ENABLED: DEFAULT_ENABLED };
