<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Automations backend

The root service behind the Automations app (`apps/automations/`).
It serves the control socket of [`docs/automations-protocol.md`](../../docs/automations-protocol.md) and carries out the **master switch** and its features:
- `rollerRemap`: while on, it runs `roller-remap-helper` (`native/automations/`) as a child process, with the user's volume acceleration level (`rollerRemap.acceleration`: off, low, medium (default)).
- `easyExit`: the driver's seat moves back when the car is switched off while it stands, and returns when the driver is back; the passenger's seat (`easyExit.passenger`, off by default) follows the passenger's belt.
  What is car-tested: "Status" below.
  What the backend does with the car, its files and settings: the protocol doc's "How the backend carries out `easyExit`".

**Shadow mode is on by default** (`easyExit.shadow`: true unless exactly `false`): easy exit runs on the car's live signals, but no motor command reaches the car; a virtual seat per seat and the decision log (`easy-exit.log`) show what it would have done.
It is a test aid, not a safety model.
How to turn it off: the protocol doc's "Shadow mode".

**Since 0.1.2** (2026-12-14) the levels are off / low / medium: medium is the curve picked on the car at visit 5 (then called low), low is a new, gentler one, and high is gone.
`rollerRemap` is off on a fresh install again (0.1.1 had it on while the app couldn't open its page); settings version 2 carries an older file over (below).
**0.2.0** adds easy exit (off until switched on; settings version 3) and its car helper, `easy-exit-helper`; app 0.2.0 needs it.
**0.2.1** fixes what easy exit's first real moves on a car showed: a stop on purpose now stops the seat right away (it was sent beside an unanswered request, which the car's gateway drops), a brief tap of the seat switch ends the move, the sitting position no longer drifts from trip to trip, and log lines from around a sleep are no longer lost.
Its stops passed on the car at visit 7 (2026-12-15).
**0.2.2** makes "Disabled with rear passengers" remember a rear-left belt heard buckled until the next switch-on after the car was off, so a passenger who unbuckles before the switch-off still blocks the exit.
Not yet tested on a car.
**0.3.0** (not yet tested on a car; app 0.3.0 needs it): easy exit recognizes the driver's seat switch from the car's own `0xB512 0x8017` signal, and a memory 1 press drops the remembered sitting position from the last return.
It also adds the passenger seat (`easyExit.passenger`, off by default).
**0.3.1** (not yet tested on a car; app 0.3.0 works with it unchanged): both seats' switch signals (`0xB512 0x8017`, `0xB512 0x8015`) are decoded completely, each seat's switch acts on that seat only, and memory 2 drops the remembered sitting position like memory 1.
**0.3.2** (not yet tested on a car; app 0.3.1 shows its new hint, app 0.3.0 works with it): the driver's seat no longer stays Out when its return event was missed: a switch-on after a head-unit sleep, a buckle or switch-on with the door open, a buckle heard through unknown belt values.
**0.3.3** (not yet tested on a car; works with app 0.3.0 and 0.3.1): a driver-profile change cancels the driver's return (`0x100b 0x8004`, an optional subscription; saved state key `profile`).
**0.3.4** (not yet tested on a car; app 0.3.2 shows its hint, apps 0.3.0 and 0.3.1 show "Out"): Out gets the detail `buckle again` when nothing new will return the seat.
**0.3.5** (comments only, no change in behaviour; works with the same apps as 0.3.4): code comments describe what each part does and point at the protocol doc.

Plain Node, no dependencies; written for the head unit's **Node 8.16.2**.

- `automations.js`: entry point, config from the environment (see its header), wires the parts below, SIGTERM.
  Nothing feature-specific beyond the list of feature modules it builds.
- `lib/backend.js`: the settings, the master switch and the features, behind the protocol's `get` and `set`.
  Each feature is a **module** with one interface (the file's header): `name`; `loadSettings(raw, fileVersion)` reads its own section of `settings.json`; `parseSet(msg)` checks its own `set` fields and returns a patch or an error; `state(section)` is its part of the state; `apply(section, prev)` brings what it runs in line with its settings (only while the master switch is on); `stop(cb)`; it emits `change`.
  The backend does the rest the same way for every feature: unknown features and `set`s while the master is off are refused, `enabled` is checked, a change is saved and then applied, master off stops every feature and writes the flag once all have stopped, master on removes it and applies every feature, and status reads `master-off` while the master is off.
- `lib/roller-remap.js`: the `rollerRemap` feature module: its settings (levels, version-1 carry-over below), the helper (`lib/helper.js`) and its status.
- `lib/easy-exit.js`: the `easyExit` feature module, the **shell** around easy exit's pure core.
  It runs the car helper (`lib/helper.js`; `AUTOMATIONS_EASY_EXIT_HELPER`, default `easy-exit-helper` beside `automations.js`, built from `../../native/automations/src/easy_exit_helper.cpp`).
  It feeds the core every helper line, the helper's start and end, the settings, Comfort's setting and ticks, each with `Date.now()` and a monotonic time from `process.hrtime`.
  It carries out what the core says: lines to the helper (through `sendLine`, where shadow mode cuts them off), the saved state, each seat's status, log lines and the next tick.
  It reports `comfort`, `off` and `error` itself, over the core's status; it answers `saveExitPosition`; and it writes the decision log (`lib/easy-exit/decision-log.js`).
  Its settings, files and environment variables: the protocol doc's "How the backend carries out `easyExit`".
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
- Master switch (`master.enabled`, default on; old settings files without it read as on): off stops the helper, then writes the flag file `/var/opt/automations/hook-disabled` atomically (`AUTOMATIONS_HOOK_FLAG` for tests), and refuses feature `set`s (`master off`); every feature reports `master-off`.
  On removes the flag and starts the enabled features.
  `master.hookLoaded` comes from the HMI's maps; `restartNeeded` is on but not loaded.
  The flag matters only to the hand install's guard (`preload/guard.sh`); the Store's guard ignores it, and with the helper stopped the loaded hook passes everything on.
  A feature toggle never needs a restart.
- `lib/hook.js`: `HookWatcher` (`master.hookLoaded`, and `rollerRemap`'s `no-hook`): `no-hook` unless `/proc/<HmiMain3D pid>/maps` lists `libroller-remap-hook.so` (re-read every 5 s; no HMI process also counts as `no-hook`).
  It wins over `error`/`starting`/`active`; the helper runs anyway.

## Test

```
node scripts/test-all.js   # the check: every suite at once on the car's Node 8.16.2 in Docker (run from the repo root)
```

Node 8 is the check: a ticket's results are `node scripts/test-all.js` (from the repo root), never a run on the Mac's Node.
It runs the core, random, process and app suites at once, one `docker run --rm` each with its own cap (`AUTOMATIONS_TEST_CAP_<SUITE>` overrides one), and prints a table of suite, result, seconds and log.
A run takes about as long as the random suite, about 2 minutes on colima with 6 CPUs.
Its last line is enough alone: `test-all: PASSED: <suites> (node v8.16.2, <arch>, at once, <n> s)`, or `test-all: FAILED: <suite> failed (exit <N>): <the suite's FAILED line>`, or `<suite> TIMED OUT after <cap> s; its last line: <...>`.
No container is left behind, interrupted or not.
The script's header has the rest.

- `--mac`: the Mac's Node, a quick loop while writing, not a result.
- `--serial`: the suites one after another, and the process suite one test at a time (`AUTOMATIONS_TEST_JOBS=1`); random keeps its workers, since it runs in virtual time.
- `--only <suite>[,<suite>]`: only those suites; `-- <args>` passes arguments to the one suite `--only` names (`node scripts/test-all.js --only process -- "easy exit"`).

The same files run on the Mac's Node alone (`node test/test.js` and the two below), also as a quick loop.

CI (`.github/workflows/test.yml` at the repo root) runs the same three suites and the app's on every push, each in its own job on `node:8.16.2-slim` with its own cap (core 5, random 15, process 5, app 5 minutes), on GitHub's x86_64 runners, the car's architecture; a Mac's colima runs the image as arm64.
A red job names its suite.

The core and process suites end on one line that is enough alone, so a run cut with `tail -1` or `grep` keeps it: `PASSED: <n> passed, 0 failed (node v8.16.2)`, or `FAILED: <n> passed, 1 failed: <test name> [<first line of its error>] (node v8.16.2)`, which names at most five failed tests, then `and N more` (the core suite says `core, node`).
The error's line says which wait timed out (`timed out waiting: first state`).
The app's suite ends the same way (its README).

`test/test.js`, the process suite: the real `automations.js` against `test/fake-helper.js` (stands in for the binary) and a fake `/proc` tree, `lib/backend.js` in-process with two fake feature modules, and easy exit's process seam (wiring only) against `test/fake-car-helper.js`.
The app's page tests are `tools/test.js` in `apps/automations/` (its README says how to run them).

The process suite runs its tests in parallel, each in its own worker process (`test/test.js` again, with `AUTOMATIONS_TEST_WORKER` set), with its own tmpdir, socket and backend; a test's lines print together when it ends, with its time (`ok   <name> (6.2 s)`).
The first line says how many workers and why.
The count is `AUTOMATIONS_TEST_JOBS` if set, else 6 in a container, else the machine's CPUs - 2, and never more than the tests picked (`test/jobs.js`, the same rule as random-test's).
`AUTOMATIONS_TEST_JOBS=1` is the serial switch: one test at a time, in the one process, as before, to rule load in or out when a test flakes (`node scripts/test-all.js --serial`, or `AUTOMATIONS_TEST_JOBS=1 node scripts/test-all.js --only process`; `test-all.js` passes it to the process suite only, since core and random run in virtual time and a serial random suite would run past its cap).
`AUTOMATIONS_TEST_KEEP=<folder>` keeps what a failed test leaves: its tmpdir (helper, car and decision logs, state files) and its whole backend output (`backend.out`) are copied to `<folder>/<name>-<pid>-<time>`, named on a `kept:` line under the FAIL; for flake hunts, where the 15 backend lines the FAIL prints aren't enough.
`test-all.js` passes it to the process suite only, and in Docker mounts the folder writable for it.

```
node test/easy-exit/core-test.js    # easy exit's core seam (also run by scripts/test-all.js)
node test/easy-exit/random-test.js  # its invariants over random sequences (also run by scripts/test-all.js): the gate before a PR
node test/easy-exit/random-test.js --quick   # 200 runs, coverage reported, not asserted: while a change is in progress
node test/easy-exit/random-test-test.js      # random-test.js itself: workers, --quick, failures (a few seconds)
```

Easy exit's behaviour is tested at its **core seam**: `lib/easy-exit/core.js` driven with helper lines and explicit times against a simulated car (`test/easy-exit/`):
- `sim-car.js`: a small car in virtual time, speaking the helper's side of the line protocol: VehicleCondition, gear (every 500 ms), speed (every 20 ms while rolling, a final 0), parking brake, and two seat modules (`0x6D` driver, `0x6E` passenger, each with its own position, hall counters, jobs and STOPs) that answer after ~200 ms, through one gateway that by default does not queue (car-tested at visit 6): a request arriving while another is unanswered is dropped, not carried out and not answered (`car.dropped`; `gatewayQueue: true` keeps the old queueing); `stopMs` makes a STOP's answer take longer (2.8 s under load) and `stopsIgnored` answers a STOP without stopping the motor; moves each axis at its measured speeds per direction (`rates`; the passenger's engine-off speeds), has end stops (`ends`), starts ~100 ms late, coasts ~6 counts and stops by itself 3 s after the last job (`car.jobs`, `seatAt(t)`, `motorsAt(t)`, `maxMotors`; `seat: 'driver' | 'passenger'`); the seat switch and the module's own moves (a fold): `seatSwitch(axis, dir, t, ms)`, `driveTo(axis, to, t)`, which a job or STOP doesn't override while held, and once released a later job from us drives the seat again; the belts message (every 200 ms, both front and both rear belts, passenger occupancy, CRC and alive counter as the car's), the doors (every 5 s and on change), remote start and the driver profile `0x100b 0x8004` (`set({ beltDR, beltPS, beltRL, beltRR, occPS, doorDR, doorPS, remoteStart, seatDR, seatPS, seatFA, seatMem1, profile })`); both seat switch signals `0xb512 0x8017` (driver) and `0xb512 0x8015` (passenger) on subscribe and on change (`set({ seatDR, seatPS })`: `[byteIndex, value]` pairs held in the 15-byte payload, bytes 10-14 `01`; `seatFA` / `seatMem1` stay aliases for byte 0 = `02` / byte 9 = `01`; `quiet` keeps them from sending, `refuseSubs` / `silentSubs` make their subscription answer `error` / never answer), while `seatSwitch()` moves the seat without it so the position fallback tests stay fallback tests; `quiet` keeps signals it should leave to a replayed recording, `quiet(keys, on)` silences them mid-run; `sleep(t)` / `wake(t)`: a head-unit sleep (silent, undelivered signal events lost) and the wake (every subscribed signal again, the condition first, the gear 30 ms later, the seat switch signal at 220 ms, the brake and speed 280 ms later, as visit 4; `noWakeResend: ['remote']` leaves the remote-start value out unless it changed during the sleep, as the car does, visit 8);
- `harness.js`: runs the core against a `SimCar`, every line at its time, ticks when the core asks; scripts car changes with `at(t, fn)`; replays a car capture beside the sim car (`loadRecording`, `replay`), `sleep(t, ms)` for a head-unit sleep (the car sleeps, the wall clock jumps, the car wakes 1 s later; `wallShift` by hand); `observe(fn)` sees every core step; collects statuses, persists, sent lines and logs;
- `fixtures/visit4-remote-start.tsv`: the visit-4 remote start capture, trimmed to the signals the core subscribes to (its header has the timeline);
- `fixtures/visit2-drive.tsv`: the visit-2 drive: condition, gear, speed (thinned above 2 km/h), parking brake and doors (its header has the timeline);
- `core-test.js`: the core seam's tests, each named for the behaviour it checks; among them the state machine as a state × event matrix, the signal decoding unit tests, replays of the fixtures, and the STOP timing sweep;
- `random-test.js`: the safety invariants (`INVARIANTS`: `{ name, step(run, input, before, r), end(run) }`, the header says what `run` holds) over seeded random event sequences.
  2000 runs by default, the seeds split over `child_process.fork` workers with the output of a single process (`AUTOMATIONS_TEST_JOBS`: 1 is serial; else 6 in a container, else this machine's CPUs - 2).
  `--quick` runs 200 and only reports the coverage.
  A failure prints its lowest failing seed, the script and the core's log; `node test/easy-exit/random-test.js 1 <seed>` replays it.
  `random-test-test.js` tests these;
- `../fake-car-helper.js`: the same `SimCar` in real time behind stdin/stdout, as the process tests' helper; the test changes the car through `FAKE_CAR_CTL` and reads it back from `FAKE_CAR_STATE`.
  `test/test.js` runs it twice as fast as the car (`CAR_SPEED`: the seat rates up, the round trip and the module's reaction down); its header says why and which waits that doesn't shorten.

Adding a car signal touches the core, these tests and the protocol doc: [`docs/adding-a-car-signal.md`](../../docs/adding-a-car-signal.md) lists every place.

### Kept in step by hand

No test compares these with each other, so a change to one means a change to all in its row.

**Lists** that the backend and the app each hold (the contract is `docs/automations-protocol.md`):

| Values | Backend | App (`apps/automations/`) | Elsewhere |
|---|---|---|---|
| `rollerRemap.acceleration` | `LEVELS` in `lib/roller-remap.js` | `ACCEL_LEVELS` in `src/view.js` | `native/automations/src/accel.h`, `test/fake-helper.js`, `visit/roller-test.sh` |
| `easyExit.exitMode` | `EXIT_MODES` in `lib/easy-exit.js` | `EXIT_MODES` in `src/view.js` | |
| `easyExit.moveBack` | `MOVE_BACK` in `lib/easy-exit/core.js` | `MOVE_BACKS` in `src/view.js` | |
| `rollerRemap.status` | `lib/roller-remap.js` (`status`), `master-off` in `lib/backend.js` | `STATUS_TEXT` in `src/view.js` | |
| `easyExit.status` and the `detail` texts of `blocked` and `out` | `status` in `lib/easy-exit/core.js`; `comfort`, `off`, `error` in `lib/easy-exit.js` | `EASY_EXIT_TEXT`, `EASY_EXIT_DETAIL` in `src/view.js` | |

The app sends a drop-down's pick by its row number, so its three setting lists must also be in the order of the items in `package/rhmiData/uiDescriptions/ID7/uiDescription.json`.
The backend's order doesn't matter.

**Stand-ins for the car** (or for its helper).
The first three are in this repo, the last two in the workspace:

| Stand-in | Plays | Used by |
|---|---|---|
| `test/easy-exit/sim-car.js` | the signals, the gateway and the seat, in virtual time, behind the helper's line protocol | the core and random tests |
| `test/fake-car-helper.js` | the helper process, around the same `SimCar` | `test/test.js` |
| `native/automations/test/fake_car.cpp` | the SOME/IP services, for the real helper (no seat model) | `native/automations/test/easy_exit_test.sh` |
| `bench/car.js` | the signals, the gateway and the seat, behind `hmictl serve`'s lines | the workspace bench (Comfort and this backend) |
| `bench/fake-easy-exit-helper.js` | the helper process, from its line protocol to `hmictl serve`'s lines | the workspace bench |

- A newly measured signal layout, gateway frame or seat timing goes into `sim-car.js` and `bench/car.js`; a layout or frame that `fake_car.cpp` sends goes there too.
- A change to the helper's line protocol goes into the real helper (`native/automations/src/easy_exit_helper.cpp`), `lib/easy-exit/protocol.js`, `sim-car.js` (so `fake-car-helper.js` has it) and `bench/fake-easy-exit-helper.js`.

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

The Store installs this from the repo tree (`../../mgu-repo.json`, tool `automations`); the workspace's `research/docs/store-tool-lifecycle.md` says how the Store reads it.

- `component.json`: an mgu-store tool, files under `/var/opt/automations/current/`, settings beside `versions/`.
  It lists exactly what the Store packs: `automations.js`, every `lib/*.js` and `lib/easy-exit/*.js` (by name: a new one must be added there and to `visit/bundle.js`; shadow mode adds `shadow.js` and `decision-log.js`), and `roller-remap-helper` and `easy-exit-helper` (0755) from `prebuilt/`; `crashNames` names both helpers.
  The Store downloads the whole folder but packs only these, so nothing of `visit/`, `preload/` or `test/` reaches the unit (`visit/bundle.js` refuses to drift from these modes, and `bench/store-sim.js` in the workspace checks each kit's file list).
- `prebuilt/roller-remap-helper`, `prebuilt/easy-exit-helper`: the helpers, built by `../../native/automations/build.sh prebuilt` and committed (the Store does not build native code, and a component's `from` can't leave its folder); `build.sh test` checks it against a fresh build and `../../native/automations/prebuilt/SHA256SUMS`.
- `systemd/automations.service`: `node /var/opt/automations/current/automations.js`, `RuntimeDirectory=automations roller-remap`, `Restart=always`, `LimitCORE=1`, `StandardOutput=journal`.
- `systemd/automations-roller-hook-guard.service.d-automations-before-inputgate.conf`: a drop-in for the Store's guard of the hook (`automations-roller-hook`, a preload tool in `mgu-repo.json`), `Before=mgu-inputgate-guard.service`.
  The Store's guard doesn't see inputgate's `EnvironmentFile=`, so inputgate's guard has to run second: it then writes both libraries into its env file, the hook first.
  Without the hook tool installed the drop-in does nothing.
- The hook itself is not in this component: the Store's preload tool installs `libroller-remap-hook.so` with its own guard, check unit and HMI drop-in (strikes 2, check after 120 s, healthy after 60 s).
- `preload/`: hand install only (visit 4), never installed by the Store: a `hmi.service` drop-in reading `/run/automations-hook.env`, a boot guard with two strikes, the master switch's flag file and a check service (adapted from mgu-inputgate's `guard.sh`).
  Kept bench-tested (above) because `visit/` still uses it.

## Hand install for the first car test (`visit/`)

Issue 09 in the workspace; the plan is the workspace's `.scratch/visits/visit04.md`.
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
0.2.2 (the belt memory) and 0.3.0 (the seat switch signal, the memory 1 fix, the passenger seat), 0.3.1 (both seats' switch signals acting per seat, memory 2), 0.3.2 (the return after a missed event: a switch-on after a sleep, the door shut last, a belt through unknown), 0.3.3 (a driver-profile change cancels the return) and 0.3.4 (the "buckle again" hint while Out) are tested off the car only.
Shadow mode is still the default on a fresh install: real seat motion needs `easyExit.shadow` set to `false`; an update keeps the setting.
