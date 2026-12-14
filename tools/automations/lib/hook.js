// SPDX-License-Identifier: GPL-3.0-or-later
// Automations backend: is the roller-remap hook loaded into the HMI? Reads <procRoot>/<pid>/maps of the
// process whose comm is HmiMain3D (or Hmi8). Node 8 compatible.
'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');

const HMI_NAMES = ['HmiMain3D', 'Hmi8'];
const HOOK_LIB = 'libroller-remap-hook.so';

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

// { loaded: true|false, detail }
function checkHook(procRoot) {
  const pid = findHmiPid(procRoot);
  if (!pid) return { loaded: false, detail: 'HMI process not found' };
  let maps;
  try { maps = fs.readFileSync(path.join(procRoot, pid, 'maps'), 'utf8'); } catch (e) {
    return { loaded: false, detail: 'cannot read the HMI\'s maps: ' + e.code };
  }
  if (maps.indexOf(HOOK_LIB) >= 0) return { loaded: true, detail: '' };
  return { loaded: false, detail: 'hook not loaded in the HMI (pid ' + pid + ')' };
}

// The hook's state, re-read every pollMs: .loaded, .detail; emits 'change' when either changes.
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
    const changed = h.loaded !== this.loaded || h.detail !== this.detail;
    this.loaded = h.loaded;
    this.detail = h.detail;
    return changed;
  }

  start() { this.timer = setInterval(() => { if (this.read()) this.emit('change'); }, this.pollMs); }

  stop() { clearInterval(this.timer); this.timer = null; }
}

module.exports = { checkHook: checkHook, findHmiPid: findHmiPid, HookWatcher: HookWatcher, HOOK_LIB: HOOK_LIB };
