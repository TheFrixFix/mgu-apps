<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Native code: how it works

The detail behind [`native/automations/README.md`](../native/automations/README.md); file paths below are inside `native/automations/` unless they start at the repo root.

The steering-wheel roller steps the volume exactly like the center-console knob and, as an option, its press mutes like the knob's, in two pieces; and easy exit's car helper is a third program:

- **`libroller-remap-hook.so`** (`src/hook.cpp`): preloaded into the HMI (`HmiMain3D`).
  Overrides `CommonAPI::SomeIP::Connection::handleProxyReceive` and sends each roller turn notification (`0xB505`/`0x8007`) as a 3-byte datagram (`'R'`, `0x07`, value; `src/protocol.h`) to `/run/roller-remap/roller.sock`, non-blocking.
  If the send fails (no helper, socket gone, queue full) the message goes on to the HMI as stock.
  Each roller press (`0x8008`: `01` down, `00` up) goes the same way (`'R'`, `0x08`, value) to a second socket, `/run/roller-remap/roller.sock.press`, which exists only while the mute is on.
  A press goes whole to one side: whoever got its `01` gets its `00`, also when the helper went away or the mute was switched in between, so the HMI never sees half a press; a `00` with no `01` before it (the value at subscribe) is the HMI's.
  Chains with `mgu-inputgate.so` through `RTLD_NEXT`; exports only that one symbol (`src/hook.map`).
- **`roller-remap-helper`** (`src/helper.cpp`): a vsomeip 3 app.
  Each datagram becomes `CommandControl.volumeStep(sink 1, value - 0x7f)` (`0xB020`, instance 1, method 4), the call the knob ends in, turned into steps by the step mode (`src/accel.h`): `--steps MODE` sets it, default `1-low`, and with `--control-stdin` a line `steps MODE` on stdin changes it live; it logs `steps MODE` at start and after each change.
  The nine modes are `1`, `1-low` and `1-medium` (1 step per click, with no, low or medium acceleration), `2` and `2-accel` (2 steps per click, flat or with the low acceleration curve `{2, 2, 3, 3, 4, 2}`), `button-250`, `button-400` and `button-600` (button-like with threshold T in ms: a notification's first click is 1 step when it is the first, follows a reversal or comes at least T ms after the previous notification with clicks, and every other click is 2 steps), and `1.5` (clicks give 1, 2, 1, 2 steps in a row, across and inside notifications, resetting after a 300 ms gap, a reversal or at the first notification).
  In the accelerating modes a slow click is always one step (two in `2-accel`); faster turning multiplies, with caps per notification and an upward budget per second (the numbers and the visit-4 data behind them: the workspace's `car-docs/steering-wheel-remap.md`).
  Before that, a guard (`src/guard.h`) ignores a notification of more than 10 clicks either way (a real one carries at most 6; `0xff` would be +128) and lets at most 12 clicks up through at once, refilled at 20 a second (down is never limited).
  It logs what it held back on stderr, at most once a second: `turn ignored: value 0xff (+128 click(s)), more than 10` and `turn limited: +1 click(s) passed as +0, upward burst`, with `; N more not logged` when lines were left out.
  With `--mute` (or a line `mute on` / `mute off`; logged as `press mutes on` / `off`) it listens on the press socket too, and a short press (`src/press.h`: up to 729 ms, the knob's limit) sends one `CommandControl.setMainSinkSoundProperty(sink 1, {27, 1})` (method 6), on the release.
  That call toggles the mute, so it is sent once per press and never repeated, also when no answer comes; a longer press does nothing.
  Turns are ignored while the roller is held, for at most 5 s (a lost release).
  Logs `AudioManager CommandControl available` / `not available` on stderr (the Automations backend reads these).
  Run by `tools/automations/`.
  Sets its own core-file limit to 1 byte first thing (`setrlimit`), so a crash ends only itself and leaves no core for the crash handler to act on.
- **`easy-exit-helper`** (`src/easy_exit_helper.cpp`): easy exit's transport, a vsomeip 3 app (`easy-exit`) that only carries messages for the backend's easy exit core: the line protocol of `docs/automations-protocol.md` ("Easy exit: the helper's line protocol"), requests on stdin (`sub`, `call … [urgent]`), answers and events on stdout (`ok`, `error`, `ev`, and `up` / `down` when a service it uses comes or goes).
  Subscriptions are requested as fields (the car's vehicle signals are fields: their values come on subscribe) and come back by themselves when a service returns.
  One call per method is out at a time, the next held until its answer (the diagnostic gateway carries one request at a time); an `urgent` call (a STOP) goes out at once, before everything held.
  A call unanswered for `--call-timeout` (3 s) fails `no reply`; one to a service not seen within `--service-wait` (2 s), or gone, fails `not there`; one out when its service goes fails `lost`.
  Stops on EOF on stdin (the backend gone), SIGTERM or SIGINT; core-file limit 1 byte like the roller helper.
  Run by `tools/automations/` while easy exit is on.
  Written from the protocol doc and the workspace's car measurements; Comfort's helper is neither used nor copied.

**Why a second program, not the roller helper with a mode:** the backend runs each feature's helper only while that feature is on and restarts it on its own (`lib/helper.js`), so the two must be two processes anyway; separate programs keep a fault in one feature's transport (a crash, a hung vsomeip, a restart loop) from taking the other feature with it, keep the roller helper's car-tested bytes unchanged (its sha256 is the same as before), and let each be car-tested and crash-listed on its own.
What they share is the build (one Makefile, image and vsomeip headers) and the test setup, which is why both live in this folder.

## Build and test

The commands are in the README.

**Prebuilt binaries.**
The mgu-store installs binaries, it does not build them, so all three are committed: `prebuilt/libroller-remap-hook.so` (the Store's preload tool `automations-roller-hook`, path in `mgu-repo.json`) and `tools/automations/prebuilt/roller-remap-helper` and `easy-exit-helper` (packed with the backend).
`prebuilt/SHA256SUMS` lists all three.
The build is reproducible (same sha256 from a fresh build folder), so `check-prebuilt` rebuilds into a scratch folder and fails if a committed binary is stale; `./build.sh test` runs it last.

`build.sh` runs `make` in an Ubuntu 18.04 amd64 image (`docker/Dockerfile`: gcc 7.5, glibc 2.27, as the car), with a time limit (`TEST_TIMEOUT`, default 600 s; each test has its own), `--rm`, and removes the container if interrupted.
`CAR_LIBS` must hold the car's `libvsomeip3.so.3.1.34`, `libvsomeip3-cfg.so.3.1.34`, `libvsomeip3-sd.so.3.1.34`, `libvsomeip2.so`, `libCommonAPI-SomeIP.so.3.1.12` and `mgu-inputgate.so`, copied from a car (not in git; the default folder is in `build.sh`).

Tests (`make test`):
- `accel_test`: the step modes (all nine through the stepper: acceleration curves, caps, upward budget, reversal and pause reset, flat modes exact, button-like on-its-own by gap, reversal and multi-click, 1.5 alternation and resets, mode parse and `set()` reset) and a replay of the visit-4 fast spin's timing.
- `guard_test`: the guard (implausible notifications ignored, the upward burst limit and its refill, down never limited, the log once a second) and replays of the visit-4 and visit-5 fast spins, which pass untouched.
- `press_test`: the press's timing (the 729 ms limit, a `00` with no `01`, a lost release).
- `check-symbol`: the hook exports the car's mangled symbol and nothing else.
- `hook_test` against a fake CommonAPI, three times: alone, preloaded before and after the car's `mgu-inputgate.so`; the press with the mute on, off, and switched or the helper gone between down and up.
- `helper_test.sh`: the helper against `fake_audiomanager` on the car's own libvsomeip3, including its core-file limit, the guard (`0xff`, `0x00` and +11 ignored, an upward burst cut to 12, both logged), `--steps` and the live `steps` and `mute` commands over stdin (`1-medium`, `1`, `2`, `1.5`, `button-400`, bad values and removed commands ignored), the press (short, long, turns while held, a lost release, no AudioManager, one call only when no answer comes), and stdin left alone without `--control-stdin`.
- `easy_exit_test.sh`: `easy-exit-helper` against `fake_car` (VehicleCondition `0x1531`, speed and brake `0xb519` with two methods, and the diagnostic gateway `0xf8a6` instance 128: method 1, then the module's answer as event `0x8001`; a reply delay, a silent mode, services stopped and offered again), on the car's own libvsomeip3: subscriptions answered and their values delivered, calls answered (and refused), diagnostic requests carried and answered, a STOP sent while a request is out and another held goes out before the held one, `no reply`, `not there`, a lost service reported (`down`, its calls failed) and back (`up`, values again without a new `sub`), bad lines, a second client beside it on the gateway (as Comfort's helper is on the car), EOF and SIGTERM.

## Status

`easy-exit-helper`: bench-tested (2026-12-15, `easy_exit_test.sh`); on the car it has heard the signals in shadow mode and moved the seat since visit 6 (2026-12-15), with the service's car checks after that (`docs/automations-backend.md`, "Status").

Bench-tested (2026-12-12, plus `check-prebuilt`; 2026-12-14, with the acceleration levels of that time; 2026-12-15, with easy exit's helper).
Car-tested once by hand at visit 4 (2026-12-13): the hook loaded beside inputgate and the roller stepped the volume 1:1; acceleration was added after.
The mute call the press sends was sent by hand on the car (visit 10, 2026-12-20), where it muted and unmuted in step with the knob.
What isn't tested on the car yet, the press as a mute included, is listed once, in [not-yet-tested.md](not-yet-tested.md).
Installing through the mgu-store (`mgu-repo.json`) was used at visit 5 (2026-12-14), with the acceleration; the hand install (`tools/automations/preload/`, `tools/automations/visit/`) is kept as files only.
