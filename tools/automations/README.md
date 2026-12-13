<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Automations backend

The root service behind the Automations app (`apps/automations/`). It serves the control socket of
[`docs/automations-protocol.md`](../../docs/automations-protocol.md) and carries out the **master switch** and its one feature,
`rollerRemap`: while on, it runs `roller-remap-helper` (`native/roller-remap/`) as a child process, with the user's
volume acceleration level (`rollerRemap.acceleration`: off, low, medium (default), high).

Plain Node, no dependencies; written for the head unit's **Node 8.16.2**.

- `automations.js`: entry point, config from the environment (see its header), status, SIGTERM.
- `lib/settings.js`: `settings.json` (on the car `/var/opt/automations/settings.json`), written atomically
  (temp file, fsync, rename, fsync of the folder); unknown fields are kept; a broken file means defaults (off);
  a missing or unknown `rollerRemap.acceleration` means `medium`.
- `lib/server.js`: `/run/automations/ctl.sock`, mode 0666, newline-delimited JSON, state on connect and after
  every change (coalesced to one per 100 ms).
- `lib/helper.js`: runs the helper, restarts it with backoff (1 s doubling to 30 s; reset after 30 s up or once it
  reaches the AudioManager). Status from its stderr: `CommandControl available` = `active`, otherwise
  `starting`; 3 failures in a row without reaching `active` = `error` (detail: exit code and last stderr line).
  On stop: SIGTERM, SIGKILL after 3 s. Started as `roller-remap-helper --accel <level> --control-stdin`; a level
  changed while it runs goes to its stdin as `accel <level>` (no restart), and its `acceleration <level>` line is
  reported back as `accelerationApplied`.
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
23 tests.

```
sh test/guard_test.sh       # preload/guard.sh on a fake root: boot (strikes, flag file, merged preloads) and check
test/guard-busybox.sh       # the same under BusyBox 1.27 (busybox:1.27.2), the car's sh
```

20 checks each. `check` is testable through `GUARD_PROC`, `GUARD_CHECK_WAIT` and `GUARD_CHECK_ONCE` (see its header).

```
sh visit/test/docker.sh     # the hand install (below) on a fake unit root: Node 8.16.2 + BusyBox 1.27.2, 300 s limit, --rm
```

56 checks: install then uninstall leaves the file list identical (times included), re-runs change nothing, a
failure at five points and a refused remount roll back, the refusals (`/` already read-write, mgu-deploy running or
holding its lock, a foreign `/var/opt/automations`), the installed guard's strikes and master flag, and both visit
scripts ending by themselves with `/run` clean. Fake `mount` and `systemctl` record every call.

## Packaging

- `component.json`: an mgu-store tool (`research/docs/store-tool-lifecycle.md` in the workspace), files under
  `/var/opt/automations/current/`, settings beside `versions/`. Draft; the Store can't install it yet.
- `systemd/automations.service`: `node /var/opt/automations/current/automations.js`, `RuntimeDirectory=automations
  roller-remap`, `Restart=always`, `LimitCORE=1`, `StandardOutput=journal`. Draft (Store install only).
- `preload/`: issue 09, the HMI preload: a `hmi.service` drop-in reading `/run/automations-hook.env`, a boot guard
  with two strikes, the master switch's flag file and a check service (adapted from mgu-inputgate's `guard.sh`).
  Both units have `LimitCORE=1` and `StandardOutput=journal` (the car's default output is null). `boot` and `check`
  are bench-tested (above); not yet run on the car.

## Hand install for the first car test (`visit/`)

Issue 09 in the workspace; the plan is the workspace's `.scratch/visits/visit04.md`. Streamed over SSH, nothing
copied to the unit first.

- `bundle.js` (Mac): builds `out/automations-visit.js` (git-ignored), `install.js` with every file inside (base64,
  sha256). Run after `native/roller-remap/build.sh`.
- `install.js` (runs on the unit, `hu 'node - <cmd>' < out/automations-visit.js`): `check` (read-only), `install`
  and `uninstall` (dry runs; `--go` writes), `status`. Writes 17 paths: the Store's layout under
  `/var/opt/automations/` (`versions/0.1.0/`, `current`, `visit-manifest.json`) and the three preload units under
  `/etc/systemd/system/` (`/` read-write only for those). Leaves out recmgr's and the crash handler's lists,
  mgu-deploy's state and drop-ins, enable links, and any `systemctl` reload/start/stop. Uninstall removes exactly the
  manifest's paths plus the tool's own files beside `versions/`, and restores the parent folders' times. Its header
  says what each refusal guards against.
- `roller-test.sh` (`hu 'sh -s 180 90 [off|low|medium|high]' < …`): the helper by hand for a fixed time, with the
  given acceleration (default off, as on visit 4), with `0xB505`/`0xB020`
  subscriptions running on until the second time; ends by itself, removes `/run/roller-remap/` if it made it.
- `backend-run.sh` (`hu 'sh -s 240' < …`): `automations.js` by hand in four steps (feature on, master off, master
  on, feature off); ends by itself.

## Status

Bench-tested only (2026-12-12). Nothing installed anywhere; the first car install is planned for visit 4.
