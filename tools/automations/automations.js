#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: a root service behind the Automations app (docs/automations-protocol.md).
// This file only wires things up: the features are modules (lib/backend.js says the interface; rollerRemap:
// lib/roller-remap.js; easyExit: lib/easy-exit.js), lib/backend.js runs the settings, the master switch and the features, lib/server.js is the
// socket. Runs on the head unit's Node 8.16.2.
//
// Environment (defaults are the head unit's paths):
//   AUTOMATIONS_SOCKET     control socket            /run/automations/ctl.sock
//   AUTOMATIONS_SETTINGS   settings file             /var/opt/automations/settings.json
//   AUTOMATIONS_HELPER     roller-remap-helper       <this folder>/roller-remap-helper
//   AUTOMATIONS_ROLLER_LOG the roller remap's log    /var/opt/automations/roller.log (beside the settings file)
//   AUTOMATIONS_HOOK_FLAG  boot guard's flag file    /var/opt/automations/hook-disabled
//   AUTOMATIONS_PROC       /proc root (tests)        /proc
//   AUTOMATIONS_HOOK_POLL_MS  how often the HMI's maps are read   5000
//   AUTOMATIONS_TIMING     JSON, overrides lib/helper.js DEFAULTS (tests)
//   AUTOMATIONS_EASY_EXIT_HELPER  easy exit's car helper  <this folder>/easy-exit-helper
//   AUTOMATIONS_EASY_EXIT_STATE   easy exit's saved state /var/opt/automations/easy-exit.json
//   AUTOMATIONS_EASY_EXIT_SHADOW_STATE  shadow mode's saved state (core + virtual offset)
//                                       /var/opt/automations/easy-exit-shadow.json (beside easy-exit.json)
//   AUTOMATIONS_EASY_EXIT_LOG     easy exit's decision log (both modes) /var/opt/automations/easy-exit.log
//   AUTOMATIONS_COMFORT_DATA      Comfort's data file (its easy exit setting) /var/opt/iteriodev-comfort/data.json
//   AUTOMATIONS_COMFORT_POLL_MS   how often it is read          2000
'use strict';

const fs = require('fs');
const path = require('path');
const Backend = require('./lib/backend').Backend;
const HookWatcher = require('./lib/hook').HookWatcher;
const ControlServer = require('./lib/server').ControlServer;
const createRollerRemap = require('./lib/roller-remap').createRollerRemap;
const createEasyExit = require('./lib/easy-exit').createEasyExit;

const env = process.env;
const easyExitState = env.AUTOMATIONS_EASY_EXIT_STATE || '/var/opt/automations/easy-exit.json';
const settingsFile = env.AUTOMATIONS_SETTINGS || '/var/opt/automations/settings.json';
const cfg = {
  socket: env.AUTOMATIONS_SOCKET || '/run/automations/ctl.sock',
  settings: settingsFile,
  helper: env.AUTOMATIONS_HELPER || path.join(__dirname, 'roller-remap-helper'),
  rollerLog: env.AUTOMATIONS_ROLLER_LOG || path.join(path.dirname(settingsFile), 'roller.log'),
  flag: env.AUTOMATIONS_HOOK_FLAG || '/var/opt/automations/hook-disabled',
  proc: env.AUTOMATIONS_PROC || '/proc',
  hookPollMs: parseInt(env.AUTOMATIONS_HOOK_POLL_MS, 10) || 5000,
  timing: env.AUTOMATIONS_TIMING ? JSON.parse(env.AUTOMATIONS_TIMING) : {},
  easyExitHelper: env.AUTOMATIONS_EASY_EXIT_HELPER || path.join(__dirname, 'easy-exit-helper'),
  easyExitState: easyExitState,
  easyExitShadowState: env.AUTOMATIONS_EASY_EXIT_SHADOW_STATE ||
    path.join(path.dirname(easyExitState), 'easy-exit-shadow.json'),
  easyExitLog: env.AUTOMATIONS_EASY_EXIT_LOG || path.join(path.dirname(easyExitState), 'easy-exit.log'),
  comfortData: env.AUTOMATIONS_COMFORT_DATA || '/var/opt/iteriodev-comfort/data.json',
  comfortPollMs: parseInt(env.AUTOMATIONS_COMFORT_POLL_MS, 10) || 2000,
};

// The Store keeps the tool in versions/<version>/: cheaply available from there; in a source tree, from component.json.
function serviceVersion() {
  const base = path.basename(__dirname);
  if (path.basename(path.dirname(__dirname)) === 'versions' && /^\d+\.\d+\.\d+/.test(base)) return base;
  try {
    const comp = JSON.parse(fs.readFileSync(path.join(__dirname, 'component.json'), 'utf8'));
    return comp && typeof comp.version === 'string' ? comp.version : '';
  } catch (e) { return ''; }
}

function log(s) { process.stderr.write('automations: ' + s + '\n'); }

const hook = new HookWatcher(cfg.proc, cfg.hookPollMs);

const helperEnv = Object.assign({}, env);
delete helperEnv.ROLLER_REMAP_SOCKET;  // the helper's socket is the hook's fixed path
if (env.AUTOMATIONS_HELPER_SOCKET) helperEnv.ROLLER_REMAP_SOCKET = env.AUTOMATIONS_HELPER_SOCKET;

const features = [
  createRollerRemap({ helper: cfg.helper, env: helperEnv, hook: hook, timing: cfg.timing, log: log,
    logFile: cfg.rollerLog }),
  createEasyExit({ helper: cfg.easyExitHelper, env: env, stateFile: cfg.easyExitState,
    shadowStateFile: cfg.easyExitShadowState, logFile: cfg.easyExitLog, version: serviceVersion(),
    comfortFile: cfg.comfortData, comfortPollMs: cfg.comfortPollMs, timing: cfg.timing, log: log }),
];
const backend = new Backend({ settingsFile: cfg.settings, flagFile: cfg.flag, hook: hook, features: features, log: log });
const server = new ControlServer({ socketPath: cfg.socket, log: log,
  handlers: { getState: () => backend.getState(), set: (msg) => backend.set(msg),
    command: (msg, cb) => backend.command(msg, cb) } });

let lastSent = JSON.stringify(backend.getState());
function maybeChanged() {
  const s = JSON.stringify(backend.getState());
  if (s === lastSent) return;
  lastSent = s;
  log('state ' + s);
  server.changed();
}
backend.on('change', maybeChanged);
hook.start();

let stopping = false;
function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  log('stopping (' + sig + ')');
  hook.stop();
  backend.stop(() => server.close(() => { log('stopped'); process.exit(0); }));
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(() => {
  log('started; ' + lastSent);
  backend.start();
});
