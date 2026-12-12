<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Automations backend

The root service behind the Automations app (`apps/automations/`). It serves the control socket of
[`docs/automations-protocol.md`](../../docs/automations-protocol.md) and carries out the **master switch** and its one feature,
`rollerRemap`: while on, it runs `roller-remap-helper` (`native/roller-remap/`) as a child process.

Plain Node, no dependencies; written for the head unit's **Node 8.16.2**.

- `automations.js`: entry point, config from the environment (see its header), status, SIGTERM.
- `lib/settings.js`: `settings.json` (on the car `/var/opt/automations/settings.json`), written atomically
  (temp file, fsync, rename, fsync of the folder); unknown fields are kept; a broken file means defaults (off).
- `lib/server.js`: `/run/automations/ctl.sock`, mode 0666, newline-delimited JSON, state on connect and after
  every change (coalesced to one per 100 ms).
- `lib/helper.js`: runs the helper, restarts it with backoff (1 s doubling to 30 s; reset after 30 s up or once it
  reaches the AudioManager). Status from its stderr: `CommandControl available` = `active`, otherwise
  `starting`; 3 failures in a row without reaching `active` = `error` (detail: exit code and last stderr line).
  On stop: SIGTERM, SIGKILL after 3 s.
- Master switch (`master.enabled`, default on; old settings files without it read as on): off stops the helper,
  then writes the flag file `/var/opt/automations/hook-disabled` atomically (`AUTOMATIONS_HOOK_FLAG` for tests), and
  refuses feature `set`s (`master off`); every feature reports `master-off`. On removes the flag and starts the
  enabled features. `master.hookLoaded`/`restartNeeded` come from the HMI's maps. Only the flag decides whether the
  boot guard loads the hook; a feature toggle never needs a restart.
- `lib/hook.js`: `no-hook` unless `/proc/<HmiMain3D pid>/maps` lists `libroller-remap-hook.so` (re-read every 5 s;
  no HMI process also counts as `no-hook`). It wins over `error`/`starting`/`active`; the helper runs anyway.

## Test

```
node test/test.js       # Mac's node
test/node8.sh           # the car's Node 8.16.2 in Docker (node:8.16.2-slim), 300 s limit, --rm
```

The real `automations.js` against `test/fake-helper.js` (stands in for the binary) and a fake `/proc` tree:
19 tests.

```
sh test/guard_test.sh       # preload/guard.sh boot on a fake root (strikes, flag file, merged preloads)
test/guard-busybox.sh       # the same under BusyBox 1.27 (busybox:1.27.2), the car's sh
```

## Packaging (drafts, untested)

- `component.json`: an mgu-store tool (`research/docs/store-tool-lifecycle.md` in the workspace), files under
  `/var/opt/automations/current/`, settings beside `versions/`.
- `systemd/automations.service`: `node /var/opt/automations/current/automations.js`, `RuntimeDirectory=automations
  roller-remap`, `Restart=always`.
- `preload/`: issue 09, the HMI preload: a `hmi.service` drop-in reading `/run/automations-hook.env`, a boot guard
  with two strikes, the master switch's flag file and a check service (adapted from mgu-inputgate's `guard.sh`).
  `boot` is tested on a fake root only; never run on the car; `check` untested.

## Status

Bench-tested only (2026-12-11). Nothing installed anywhere.
