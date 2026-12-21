// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: is the roller-remap hook loaded into the HMI? Reads <procRoot>/<pid>/maps of the
// process whose comm is HmiMain3D (or Hmi8). The Store installs each version in its own folder and the maps name the
// real one, so they also say which version is loaded: after an update the old one stays until the HMI restarts.
// Node 8 compatible.
'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');

const HMI_NAMES = ['HmiMain3D', 'Hmi8'];
const HOOK_LIB = 'libroller-remap-hook.so';
const VERSION_RE = /\/versions\/(\d+)\.(\d+)\.(\d+)\/libroller-remap-hook\.so/;
// The first hook version that takes the roller's press (native/automations/README.md).
const PRESS_SINCE = [0, 2, 0];

// The hook the maps name takes the press; one with no version in its path counts as too old.
function supportsPress(maps) {
  const m = VERSION_RE.exec(maps);
  if (!m) return false;
  for (let i = 0; i < 3; i++) {
    const d = Number(m[i + 1]) - PRESS_SINCE[i];
    if (d !== 0) return d > 0;
  }
  return true;
}

function findHmiPid(procRoot) {
  let entries;
  try { entries = fs.readdirSync(procRoot); } catch (e) { return null; }
  for (let i = 0; i < entries.length; i++) {
    const pid = entries[i];
    if (!/^\d+$/.test(pid)) continue;
    let comm;
    try { comm = fs.readFileSync(path.join(procRoot, pid, 'comm'), 'utf8').trim(); } catch (e) { continue; }
    if (HMI_NAMES.indexOf(comm) >= 0) return pid;
  }
  return null;
}

// { loaded: true|false, pressSupported: true|false (the loaded hook takes the roller's press), detail }
function checkHook(procRoot) {
  const pid = findHmiPid(procRoot);
  if (!pid) return { loaded: false, pressSupported: false, detail: 'HMI process not found' };
  let maps;
  try { maps = fs.readFileSync(path.join(procRoot, pid, 'maps'), 'utf8'); } catch (e) {
    return { loaded: false, pressSupported: false, detail: 'cannot read the HMI\'s maps: ' + e.code };
  }
  if (maps.indexOf(HOOK_LIB) >= 0) return { loaded: true, pressSupported: supportsPress(maps), detail: '' };
  return { loaded: false, pressSupported: false, detail: 'hook not loaded in the HMI (pid ' + pid + ')' };
}

// The hook's state, re-read every pollMs: .loaded, .pressSupported, .detail; emits 'change' when one of them changes.
class HookWatcher extends EventEmitter {
  constructor(procRoot, pollMs) {
    super();
    this.procRoot = procRoot;
    this.pollMs = pollMs;
    this.timer = null;
    this.read();
  }

  read() {
    const h = checkHook(this.procRoot);
    const changed = h.loaded !== this.loaded || h.pressSupported !== this.pressSupported || h.detail !== this.detail;
    this.loaded = h.loaded;
    this.pressSupported = h.pressSupported;
    this.detail = h.detail;
    return changed;
  }

  start() { this.timer = setInterval(() => { if (this.read()) this.emit('change'); }, this.pollMs); }

  stop() { clearInterval(this.timer); this.timer = null; }
}

module.exports = { checkHook: checkHook, findHmiPid: findHmiPid, HookWatcher: HookWatcher, HOOK_LIB: HOOK_LIB };
