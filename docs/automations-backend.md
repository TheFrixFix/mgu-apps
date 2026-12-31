<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Automations service: how it works

The detail behind [`tools/automations/README.md`](../tools/automations/README.md); file paths below are inside `tools/automations/` unless they start at the repo root.

The service serves the control socket of [`docs/automations-protocol.md`](automations-protocol.md) and carries out the **master switch** and its features:
- `rollerRemap`: while on, it runs `roller-remap-helper` (`native/automations/`) as a child process, with the user's volume acceleration level (`rollerRemap.acceleration`: off, low, medium (default)).
- `easyExit`: the driver's seat moves back when the car is switched off while it stands, or when the driver unbuckles and opens the door in P, and returns when the driver is back; the passenger's seat (`easyExit.passenger`, off by default) follows the passenger's belt.
  What is car-tested: "Status" below.
  What the backend does with the car, its files and settings: the protocol doc's "How the backend carries out `easyExit`".

**Shadow mode is off by default** (`easyExit.shadow`: false unless exactly `true` in a settings file of version 4 or newer): with it on, easy exit runs on the car's live signals, but no motor command reaches the car; a virtual seat per seat and the decision log (`easy-exit.log`) show what it would have done.
It is a test aid for development, not a safety model: it is how a new car signal or a change to the core is watched on the car without motion.
The app has no switch for it; how to turn it on and off: the protocol doc's "Shadow mode".

Plain Node, no dependencies; written for the head unit's **Node 8.16.2**.

- `automations.js`: entry point, config from the environment (see its header), wires the parts below, SIGTERM.
  Nothing feature-specific beyond the list of feature modules it builds.
- `lib/backend.js`: the settings, the master switch and the features, behind the protocol's `get` and `set`.
  Each feature is a **module** with one interface (the file's header): `name`; `loadSettings(raw, fileVersion)` reads its own section of `settings.json`; `parseSet(msg)` checks its own `set` fields and returns a patch or an error; `state(section)` is its part of the state; `apply(section, prev)` brings what it runs in line with its settings (only while the master switch is on); `stop(cb)`; it emits `change`.
  The backend does the rest the same way for every feature: unknown features and `set`s while the master is off are refused, `enabled` is checked, a change is saved and then applied, master off stops every feature and writes the flag once all have stopped, master on removes it and applies every feature, and status reads `master-off` while the master is off.
- `lib/roller-remap.js`: the `rollerRemap` feature module: its settings (levels, version-1 carry-over below), the helper (`lib/helper.js`) and its status.
- `lib/easy-exit.js`: the `easyExit` feature module, the **shell** around easy exit's pure core.
  It runs the car helper (`lib/helper.js`; `AUTOMATIONS_EASY_EXIT_HELPER`, default `easy-exit-helper` beside `automations.js`, built from `native/automations/src/easy_exit_helper.cpp`).
  It feeds the core every helper line, the helper's start and end, the settings, Comfort's setting and ticks, each with `Date.now()` and a monotonic time from `process.hrtime`.
  It carries out what the core says: lines to the helper (through `sendLine`, where shadow mode cuts them off), the saved state, each seat's status, log lines and the next tick.
  It reports `comfort`, `off` and `error` itself, over the core's status; it answers `saveExitPosition`; and it writes the decision log (`lib/easy-exit/decision-log.js`).
  Its settings, files and environment variables: the protocol doc's "How the backend carries out `easyExit`".
  Each seat has its own settings: the driver's at the top level of the section, the passenger's in `passenger`, `rearBlock` included; a passenger part loaded without it takes the top-level value; only `shadow` is shared.
  A `returnIfMoved` from an older file or app is ignored.
- **Comfort's easy exit** (`lib/easy-exit.js`): Comfort (`iteriodev-comfort`, the Seats app's tool) may stay installed, but its easy exit and ours must not both run.
  The backend reads Comfort's setting from its data file (`AUTOMATIONS_COMFORT_DATA`, default `/var/opt/iteriodev-comfort/data.json`) every 2 s (`AUTOMATIONS_COMFORT_POLL_MS`) while the master switch is on.
  Where Comfort keeps it:
  - `settings.easyExit`, a boolean, in that file: one line of JSON (`{"ambient":…,"exit":{"driver":{…},"passenger":null},…,"settings":{"easyExit":false}}`), root-owned, mode 0644, one switch for both seats.
    Comfort writes it by temp file and rename, after every change of any of its data, so the backend reads the file and compares the value rather than watching the mtime.
  - Comfort counts it as **on unless it is exactly `false`**: a missing file, a file that isn't JSON (a 0-byte one was seen at visit 3) or no `settings` read as on.
    The backend reads it the same way, and an unreadable file as on too.
    **Choice:** with no Comfort folder (`/var/opt/iteriodev-comfort`), Comfort isn't installed and counts as off.
    The backend checks only the switch; Comfort also needs a saved exit pose (`exit.driver`) before its automatic exit runs, so this is the conservative reading.
  - Confirmed for Comfort 0.6.7, the version on the car: the key and shape in every copy of the car's file from the visits (on at visit 1, off at visits 2 and 3), and the rule and the write in Comfort 0.6.7's own source (the workspace's `research/docs/comfort-tool.md`, "The easy exit setting in data.json").
    Not known: the value on the car now (on at visit 4, by Comfort's behaviour).
- `lib/easy-exit/`: easy exit's **pure core**, no clock, timers or I/O; `core.js` is its one interface, `init(opts)` and `step(state, input) → { state, out }` (inputs and outputs in its header).
  Each file's header says more (`core.js`, `signals.js` and `shadow.js` map their parts to function names):
  - `core.js`: the state machine, one instance per seat (the driver's at the top level of the state, the passenger's under `passenger`), the saved state, and the glue between the files below;
  - `signals.js`: the car's events decoded into the values heard and the edges the state machine reacts to, and the levels it checks (standing, belts, doors, seat switches);
  - `motion.js`: the seat motion controller, one per seat: axes to their targets, steered by position;
  - `link.js`: helper requests with ids, and both seat modules' requests through one shared gateway queue;
  - `protocol.js`: the helper's line protocol and the diagnostic frames;
  - `shadow.js`: shadow mode's cut-off between the core and the helper, and a virtual seat per seat;
  - `decision-log.js`: the bounded decision log file, and the tracker of car-signal changes it logs.
- `lib/settings.js`: `settings.json` (on the car `/var/opt/automations/settings.json`), written atomically (temp file, fsync, rename, fsync of the folder); owns the file's `version` and `master`, each feature module reads its own section; unknown fields are kept; a broken file means defaults (off, medium); a missing or unknown `rollerRemap.acceleration` means `medium`.
  Settings version 2: a version-1 file (service 0.1.0 and 0.1.1) has its level carried over (`low`, `medium`, `high` → `medium`, `off` stays) and, without `rollerRemap.enabled`, stays on (0.1.1's default); in a version-2 file a missing `enabled` means off.
- `lib/server.js`: `/run/automations/ctl.sock`, mode 0666, newline-delimited JSON, state on connect and after every change (coalesced to one per 100 ms).
  Transport only: `set` lines and other commands (`saveExitPosition`, answered when done) go whole to `lib/backend.js`, which hands a command to the feature that has it (`commands`) and saves the settings it returns as a `set` would.
- `lib/helper.js`: runs the helper, restarts it with backoff (1 s doubling to 30 s; reset after 30 s up or once it reaches the AudioManager).
  Status from its stderr: `CommandControl available` = `active`, otherwise `starting`; 3 failures in a row without reaching `active` = `error` (detail: exit code and last stderr line).
  On stop: SIGTERM, SIGKILL after 3 s.
  Started as `roller-remap-helper --accel <level> --control-stdin`; a level changed while it runs goes to its stdin as `accel <level>` (no restart), and its `acceleration <level>` line is reported back as `accelerationApplied`.
  `rollerRemap.doubleSteps` (default off) adds `--double`, and goes to a running helper as `double on` / `double off`.
  `rollerRemap.pressMutes` (default off) likewise: `--mute`, `mute on` / `mute off`.
  The helper's guard lines (`turn ignored:`, `turn limited:`) and its start, stop and backoff also go to `/var/opt/automations/roller.log`, a second `DecisionLog` (`lib/easy-exit/decision-log.js`) bounded at 64 KB with one `.1`, so they outlive the journal, which keeps a few minutes and is cleared at each wake (`docs/automations-protocol.md`, "Roller log").
- Master switch (`master.enabled`, default on; old settings files without it read as on): off stops the helper, then writes the flag file `/var/opt/automations/hook-disabled` atomically (`AUTOMATIONS_HOOK_FLAG` for tests), and refuses feature `set`s (`master off`); every feature reports `master-off`.
  On removes the flag and starts the enabled features.
  `master.hookLoaded` comes from the HMI's maps; `restartNeeded` is on but not loaded.
  The flag matters only to the hand install's guard (`preload/guard.sh`); the Store's guard ignores it, and with the helper stopped the loaded hook passes everything on.
  A feature toggle never needs a restart.
- `lib/hook.js`: `HookWatcher` (`master.hookLoaded`, and `rollerRemap`'s `no-hook`): `no-hook` unless `/proc/<HmiMain3D pid>/maps` lists `libroller-remap-hook.so` (re-read every 5 s; no HMI process also counts as `no-hook`).
  It wins over `error`/`starting`/`active`; the helper runs anyway.
  `rollerRemap.pressSupported`: the maps name the hook's real path (`/var/opt/automations-roller-hook/versions/<version>/…`), so the loaded hook's version is read from there; the press needs 0.2.0 (`PRESS_SINCE`).

## Test

```
node scripts/test-all.js   # the check: every suite at once on the car's Node 8.16.2 in Docker (run from the repo root)
```

It runs the core, random, process and app suites at once on the car's Node, each in its own container, and prints a table of suite, result, seconds and log; about 2 minutes.
Its last line says what passed or which suite failed, and the flags (`--only`, `--serial`) are in the script's header.
CI (`.github/workflows/test.yml`) runs the same suites on every push, and on a pull request from a fork.

The quick loop while writing is one suite, still on Node 8: `node scripts/test-all.js --only process -- '<test name>'`.

`test/test.js`, the process suite: the real `automations.js` against `test/fake-helper.js` (stands in for the binary) and a fake `/proc` tree, `lib/backend.js` in-process with two fake feature modules, and easy exit's process seam (wiring only) against `test/fake-car-helper.js`.
It runs its tests in parallel, each in its own worker process with its own tmpdir, socket and backend; `AUTOMATIONS_TEST_JOBS` sets the count (1 is serial), and `AUTOMATIONS_TEST_KEEP=<folder>` keeps what a failed test leaves.
The app's page tests are `tools/test.js` in `apps/automations/` (its README says how to run them).

```
node scripts/test-all.js --only core                  # easy exit's core seam
node scripts/test-all.js --only random                # its invariants over random sequences: the gate before a PR
node scripts/test-all.js --only random -- --quick     # 200 runs, coverage reported, not asserted: while a change is in progress
node tools/automations/test/easy-exit/random-test-test.js   # random-test.js itself: workers, --quick, failures (a few seconds)
```

Easy exit's behaviour is tested at its **core seam**: `lib/easy-exit/core.js` driven with helper lines and explicit times against a simulated car (`test/easy-exit/`):
- `sim-car.js`: a small car in virtual time, speaking the helper's side of the line protocol: the car's signals, the diagnostic gateway and both seat modules at their measured timings and speeds, the seat switches, and a head-unit sleep and wake (its header lists what it sends and how a test changes it, `DEFAULTS` its options);
- `harness.js`: runs the core against a `SimCar`, every line at its time, ticks when the core asks; scripts car changes, replays a car capture beside the sim car, and collects statuses, persists, sent lines and logs (its header has the calls and the gotchas);
- `fixtures/visit4-remote-start.tsv`: the visit-4 remote start capture, trimmed to the signals the core subscribes to (its header has the timeline);
- `fixtures/visit2-drive.tsv`: the visit-2 drive: condition, gear, speed (thinned above 2 km/h), parking brake and doors (its header has the timeline);
- `fixtures/visit2-fold.tsv` and `fixtures/visit8-fold-off.tsv`: front backrest folds with the car on (visit 2) and after a switch-off (visit 8): condition, the seat module's own positions and the Check Control list (their headers have the timelines);
- `fixtures/visit8-remote-start.tsv`: a remote start with the driver getting in and switching the car on while it is still reported active (visit 8; its header has the timeline);
- `fixtures/visit10-fold-return.tsv`: a whole stop with a fold while Out and the buckle right after the raise (visit 10): the signals the core subscribes to, without the seat switches, the park functions and the profile;
- `fixtures/visit10-belts-stop.tsv`: the car stopping the gear and the belts about 60 s after a switch-off, until the next switch-on (visit 10);
- `fixtures/visit10-remote-start.tsv`: a stop with a lock, a sleep and a remote start, then a switch-off and a switch-on in P (visit 10);
- `fixtures/visit11-buckle-in-exit.tsv`, `visit11-fold-ready.tsv` and `visit11-profile-exit.tsv`: the exit on unbuckling with the door open (visit 11): buckled during it and a change of mind after it, the backrest folded, and right after a driver-profile change (their headers have the timelines);
- `fixtures/visit12-long-car-move.tsv`: the door opened during the car's own 4 s move to a driver profile's place (visit 12; its header has the timeline);
- `fixtures/visit12-guest-stopped-return.tsv`, `visit12-switch-off-from-d.tsv` and `visit12-fold-out-car-off.tsv`: cut from the decision log (visit 12's log read), so only each signal's changes, without the car's repeats (`withGearRepeats` in `core-test.js` adds the gear's): a guest's cycle while the seat is Out, a switch-off straight from D, and two backrest folds while Out with the car off (their headers have the timelines);
- `core-test.js`: the core seam's tests, each named for the behaviour it checks; among them the state machine as a state × event matrix, the signal decoding unit tests, replays of the fixtures, and the STOP timing sweep;
- `random-test.js`: the safety invariants (`INVARIANTS`: `{ name, step(run, input, before, r), end(run) }`, the header says what `run` holds) over seeded random event sequences.
  2000 runs by default, the seeds split over `child_process.fork` workers with the output of a single process (`AUTOMATIONS_TEST_JOBS`: 1 is serial; else 6 in a container, else this machine's CPUs - 2).
  `--quick` runs 200 and only reports the coverage.
  A failure prints its lowest failing seed, the script and the core's log; `node scripts/test-all.js --only random -- 1 <seed>` replays it.
  `random-test-test.js` tests these;
- `../fake-car-helper.js`: the same `SimCar` in real time behind stdin/stdout, as the process tests' helper; the test changes the car through `FAKE_CAR_CTL` and reads it back from `FAKE_CAR_STATE`.
  `test/test.js` runs it twice as fast as the car (`CAR_SPEED`: the seat rates up, the round trip and the module's reaction down); its header says why and which waits that doesn't shorten.

Adding a car signal touches the core, these tests and the protocol doc: [`docs/adding-a-car-signal.md`](adding-a-car-signal.md) lists every place.

```
sh test/guard_test.sh       # preload/guard.sh on a fake root: boot (strikes, flag file, merged preloads) and check
test/guard-busybox.sh       # the same under BusyBox 1.27 (busybox:1.27.2), the car's sh
```

`check` is testable through `GUARD_PROC`, `GUARD_CHECK_WAIT` and `GUARD_CHECK_ONCE` (see its header).

```
sh visit/test/docker.sh     # the hand install (below) on a fake unit root: Node 8.16.2 + BusyBox 1.27.2, 300 s limit, --rm
```

It checks that install then uninstall leaves the file list identical (times included), re-runs change nothing, a failure at five points and a refused remount roll back, the refusals (`/` already read-write, mgu-deploy running or holding its lock, a foreign `/var/opt/automations`), the installed guard's strikes and master flag, and both visit scripts ending by themselves with `/run` clean.
Fake `mount` and `systemctl` record every call.

## Packaging

What the Store does with each of the three parts, from `mgu-repo.json` and `tools/automations/component.json`:
- **The app** is built on the unit from `apps/automations/` (`build: unit`).
- **The service** gets the files `component.json` lists (the Node service, and the two helpers from `tools/automations/prebuilt/`), `automations.service`, and one ordering drop-in for the hook's guard (below).
- **The hook** is a Store preload tool: the Store packs only `libroller-remap-hook.so` and writes its own guard (`automations-roller-hook-guard.service`, a check unit, and the HMI drop-in `zz-automations-roller-hook.conf`).
  Two failed head-unit starts in a row (`strikes: 2`) and the guard leaves the hook out; it counts a start as good once the HMI has run `healthySeconds: 60`, checked `checkAfterSeconds: 120` after boot.
  Two strikes stay below the deploy tool's safe mode, which needs three.
- **Next to mgu-inputgate.**
  The Store's guard reads only `Environment=` lines for another preload, not inputgate's `EnvironmentFile=`, and the last `LD_PRELOAD` wins.
  So the hook's id sorts before inputgate's drop-in, and the service's drop-in orders the hook's guard before inputgate's: inputgate's guard then writes both libraries, the hook first, inputgate second.
  Both stay loaded.
- The hand-install tooling (`tools/automations/visit/`, its `guard.sh` and units, below) is never part of a Store install.

The service's own files:

The Store installs this from the repo tree (`mgu-repo.json`, tool `automations`); the workspace's `research/docs/store-tool-lifecycle.md` says how the Store reads it.

- `component.json`: an mgu-store tool, files under `/var/opt/automations/current/`, settings beside `versions/`.
  It lists exactly what the Store packs: `automations.js`, every `lib/*.js` and `lib/easy-exit/*.js` (by name), and `roller-remap-helper` and `easy-exit-helper` (0755) from `prebuilt/`; `crashNames` names both helpers.
  The Store downloads the whole folder but packs only these, so nothing of `visit/`, `preload/` or `test/` reaches the unit (`visit/bundle.js` refuses to drift from these modes, and `bench/store-sim.js` in the workspace checks each kit's file list).
- `prebuilt/roller-remap-helper`, `prebuilt/easy-exit-helper`: the helpers, built by `native/automations/build.sh prebuilt` and committed (the Store does not build native code, and a component's `from` can't leave its folder); `build.sh test` checks it against a fresh build and `native/automations/prebuilt/SHA256SUMS`.
- `systemd/automations.service`: `node /var/opt/automations/current/automations.js`, `RuntimeDirectory=automations roller-remap`, `Restart=always`, `LimitCORE=1`, `StandardOutput=journal`.
- `systemd/automations-roller-hook-guard.service.d-automations-before-inputgate.conf`: a drop-in for the Store's guard of the hook (`automations-roller-hook`, a preload tool in `mgu-repo.json`), `Before=mgu-inputgate-guard.service`.
  The Store's guard doesn't see inputgate's `EnvironmentFile=`, so inputgate's guard has to run second: it then writes both libraries into its env file, the hook first.
  Without the hook tool installed the drop-in does nothing.
- The hook itself is not in this component: the Store's preload tool installs `libroller-remap-hook.so` with its own guard, check unit and HMI drop-in (strikes 2, check after 120 s, healthy after 60 s).
- `preload/`: hand install only (visit 4), never installed by the Store: a `hmi.service` drop-in reading `/run/automations-hook.env`, a boot guard with two strikes, the master switch's flag file and a check service (adapted from mgu-inputgate's `guard.sh`).
  Kept bench-tested (above) because `visit/` still uses it.

## Hand install for the first car test (`visit/`)

For visit 4, the first car test of the roller remap.
Streamed over SSH, nothing copied to the unit first.

- `bundle.js` (Mac): builds `out/automations-visit.js` (git-ignored), `install.js` with every file inside (base64, sha256).
  Run after `native/automations/build.sh`.
- `install.js` (runs on the unit, `hu 'node - <cmd>' < out/automations-visit.js`): `check` (read-only), `install` and `uninstall` (dry runs; `--go` writes), `status`.
  Writes 29 paths: the Store's layout under `/var/opt/automations/` (`versions/<component.json's version>/`, `current`, `visit-manifest.json`) and the three preload units under `/etc/systemd/system/` (`/` read-write only for those).
  Leaves out recmgr's and the crash handler's lists, mgu-deploy's state and drop-ins, enable links, and any `systemctl` reload/start/stop.
  Uninstall removes exactly the manifest's paths plus the tool's own files beside `versions/`, and restores the parent folders' times.
  Its header says what each refusal guards against.
- `roller-test.sh` (`hu 'sh -s 180 90 [off|low|medium]' < …`): the helper by hand for a fixed time, with the given acceleration (default off, as on visit 4), with `0xB505`/`0xB020` subscriptions running on until the second time; ends by itself, removes `/run/roller-remap/` if it made it.
- `backend-run.sh` (`hu 'sh -s 240' < …`): `automations.js` by hand in four steps (feature on, master off, master on, feature off); ends by itself.

## Status

Hand-installed once for the first car test (visit 4, 2026-12-13) and removed the same day.
Installed from the Store at visit 5 (2026-12-14, the roller remap).
Easy exit (0.2.0) decided right in shadow mode on the car and moved the seat there and back, but stops on purpose came about 3 s late; 0.2.1 fixes that and passed the parked motion test on the car (visit 7, 2026-12-15).
0.3.0, installed from the Store at visit 8 (2026-12-18), passed there with 0.2.2's rear belt memory, the driver's seat switch signal stopping a move, and memory 1 dropping the remembered sitting position.
0.3.6's out position check passed at visit 9 (2026-12-20).
0.4.2's return waiting for the seat module's own drive back after a fold passed at visit 10 (2026-12-20), and so did 0.4.3's exit after a remote start.
0.4.4's exit on unbuckling with the door open, with the car on, passed at visit 11 (2026-12-20), and with it 0.3.1's forward tap of the driver's switch stopping the exit and 0.3.2's return when the door shuts last.
What isn't tested on the car yet is listed once, in [not-yet-tested.md](not-yet-tested.md).
Up to 0.4.7, shadow mode was the default on a fresh install, so the car tested here moves its seat because `easyExit.shadow` was set to `false` by hand (visit 6); 0.4.8 starts live and reads that setting as off in any older file.
