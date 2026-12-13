#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: a root service behind the Automations app (docs/automations-protocol.md).
// Stage 1 runs one feature, rollerRemap: the steering-wheel roller steps the volume like the center-console knob,
// through roller-remap-helper (native/roller-remap/), with the acceleration level the user picked (passed as
// --accel at start, changed live over the helper's stdin). Runs on the head unit's Node 8.16.2.
//
// Environment (defaults are the head unit's paths):
//   AUTOMATIONS_SOCKET     control socket            /run/automations/ctl.sock
//   AUTOMATIONS_SETTINGS   settings file             /var/opt/automations/settings.json
//   AUTOMATIONS_HELPER     roller-remap-helper       <this folder>/roller-remap-helper
//   AUTOMATIONS_HOOK_FLAG  boot guard's flag file    /var/opt/automations/hook-disabled
//   AUTOMATIONS_PROC       /proc root (tests)        /proc
//   AUTOMATIONS_HOOK_POLL_MS  how often the HMI's maps are read   5000
//   AUTOMATIONS_TIMING     JSON, overrides lib/helper.js DEFAULTS (tests)
'use strict';

const fs = require('fs');
const path = require('path');
const settingsLib = require('./lib/settings');
const HelperRunner = require('./lib/helper').HelperRunner;
const checkHook = require('./lib/hook').checkHook;
const ControlServer = require('./lib/server').ControlServer;

const env = process.env;
const cfg = {
  socket: env.AUTOMATIONS_SOCKET || '/run/automations/ctl.sock',
  settings: env.AUTOMATIONS_SETTINGS || '/var/opt/automations/settings.json',
  helper: env.AUTOMATIONS_HELPER || path.join(__dirname, 'roller-remap-helper'),
  flag: env.AUTOMATIONS_HOOK_FLAG || '/var/opt/automations/hook-disabled',
  proc: env.AUTOMATIONS_PROC || '/proc',
  hookPollMs: parseInt(env.AUTOMATIONS_HOOK_POLL_MS, 10) || 5000,
  timing: env.AUTOMATIONS_TIMING ? JSON.parse(env.AUTOMATIONS_TIMING) : {},
};

function log(s) { process.stderr.write('automations: ' + s + '\n'); }

let settings = settingsLib.load(cfg.settings, log);
let hook = checkHook(cfg.proc);

const helperEnv = Object.assign({}, env);
delete helperEnv.ROLLER_REMAP_SOCKET;  // the helper's socket is the hook's fixed path
if (env.AUTOMATIONS_HELPER_SOCKET) helperEnv.ROLLER_REMAP_SOCKET = env.AUTOMATIONS_HELPER_SOCKET;
// each start gets the current level; a change while it runs goes over its stdin (setAcceleration)
const helperArgs = () => ['--accel', settings.rollerRemap.acceleration, '--control-stdin'];
const helper = new HelperRunner({ cmd: cfg.helper, args: helperArgs, env: helperEnv, log: log, timing: cfg.timing });

function rollerStatus() {
  if (!settings.master.enabled) return { status: 'master-off', detail: '' };
  if (!settings.rollerRemap.enabled) return { status: 'off', detail: '' };
  if (!hook.loaded) return { status: 'no-hook', detail: hook.detail };
  if (helper.failing) return { status: 'error', detail: helper.lastError };
  if (helper.phase === 'active') return { status: 'active', detail: '' };
  return { status: 'starting', detail: helper.lastError };
}

function getState() {
  const r = rollerStatus();
  const m = settings.master.enabled;
  const rr = settings.rollerRemap;
  return { version: 1, master: { enabled: m, hookLoaded: hook.loaded, restartNeeded: m && !hook.loaded },
    rollerRemap: { enabled: rr.enabled, status: r.status, detail: r.detail, acceleration: rr.acceleration, accelerationApplied: helper.acceleration } };
}

// Brings the helper and the flag file in line with the settings.
function apply() {
  if (settings.master.enabled && settings.rollerRemap.enabled) helper.start();
  else helper.stop();
  syncFlag();
}

function syncFlag() {
  try {
    if (settings.master.enabled) settingsLib.removeFlag(cfg.flag);
    else if (!fs.existsSync(cfg.flag)) settingsLib.writeFlag(cfg.flag);
    return true;
  } catch (e) {
    log('flag: cannot update ' + cfg.flag + ': ' + e.message);
    return false;
  }
}

function set(feature, enabled) {
  if (feature !== 'master' && !settings.master.enabled) return 'master off';
  if (settings[feature].enabled === enabled) return null;
  const next = JSON.parse(JSON.stringify(settings));
  next[feature].enabled = enabled;
  try {
    settingsLib.save(cfg.settings, next);
  } catch (e) {
    log('settings: cannot write ' + cfg.settings + ': ' + e.message);
    return 'cannot save the setting';
  }
  settings = next;
  log(feature + ' ' + (enabled ? 'on' : 'off'));
  if (feature === 'master' && !enabled) {
    // stop first, then the flag (protocol: "stops every feature's process, then creates the flag file")
    helper.stop(() => { syncFlag(); maybeChanged(); });
    return null;
  }
  apply();
  return null;
}

// The roller's acceleration level: saved, then sent to a running helper at once (no restart).
function setAcceleration(level) {
  if (!settings.master.enabled) return 'master off';
  if (settings.rollerRemap.acceleration === level) return null;
  const next = JSON.parse(JSON.stringify(settings));
  next.rollerRemap.acceleration = level;
  try {
    settingsLib.save(cfg.settings, next);
  } catch (e) {
    log('settings: cannot write ' + cfg.settings + ': ' + e.message);
    return 'cannot save the setting';
  }
  settings = next;
  log('rollerRemap acceleration ' + level);
  helper.send('accel ' + level);
  return null;
}

const server = new ControlServer({ socketPath: cfg.socket, handlers: { getState: getState, set: set, setAcceleration: setAcceleration }, log: log });

let lastSent = JSON.stringify(getState());
function maybeChanged() {
  const s = JSON.stringify(getState());
  if (s === lastSent) return;
  lastSent = s;
  log('state ' + s);
  server.changed();
}
helper.on('change', maybeChanged);

const hookTimer = setInterval(() => { hook = checkHook(cfg.proc); maybeChanged(); }, cfg.hookPollMs);

let stopping = false;
function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  log('stopping (' + sig + ')');
  clearInterval(hookTimer);
  helper.stop(() => server.close(() => { log('stopped'); process.exit(0); }));
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(() => {
  log('started; ' + lastSent);
  apply();
});
