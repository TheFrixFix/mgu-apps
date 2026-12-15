<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Native code for Automations (the roller remap, and easy exit's car helper)

Our native code for the Automations service, built with one toolchain and tested on the car's own vsomeip. The
steering-wheel roller steps the volume exactly like the center-console knob (stage 1: volume only; the roller press is
untouched), in two pieces; and easy exit's car helper is a third program:

- **`libroller-remap-hook.so`** (`src/hook.cpp`): preloaded into the HMI (`HmiMain3D`). Overrides
  `CommonAPI::SomeIP::Connection::handleProxyReceive` and sends each roller turn notification (`0xB505`/`0x8007`)
  as a 3-byte datagram (`'R'`, `0x07`, value; `src/protocol.h`) to `/run/roller-remap/roller.sock`, non-blocking.
  If the send fails (no helper, socket gone, queue full) the message goes on to the HMI as stock. Chains with
  `mgu-inputgate.so` through `RTLD_NEXT`; exports only that one symbol (`src/hook.map`).
- **`roller-remap-helper`** (`src/helper.cpp`): a vsomeip 3 app. Each datagram becomes
  `CommandControl.volumeStep(sink 1, value - 0x7f)` (`0xB020`, instance 1, method 4), the call the knob ends in,
  scaled by the acceleration (`src/accel.h`): `--accel off|low|medium` (default off = exactly the clicks), and
  with `--control-stdin` a line `accel LEVEL` on stdin changes it live; it logs `acceleration LEVEL` at start and
  after each change. A slow click is always one step; faster turning multiplies, with caps per notification and an
  upward budget per second (the numbers and the visit-4 data behind them: the workspace's
  `car-docs/steering-wheel-remap.md`).
  Logs `AudioManager CommandControl available` / `not available` on stderr (the Automations backend reads these).
  Run by `tools/automations/`. Sets its own core-file limit to 1 byte first thing (`setrlimit`), so a crash ends only
  itself and leaves no core for the crash handler to act on.
- **`easy-exit-helper`** (`src/easy_exit_helper.cpp`): easy exit's transport, a vsomeip 3 app (`easy-exit`) that only
  carries messages for the backend's easy exit core: the line protocol of `../../docs/automations-protocol.md` ("Easy
  exit: the helper's line protocol"), requests on stdin (`sub`, `call … [urgent]`), answers and events on stdout
  (`ok`, `error`, `ev`, and `up` / `down` when a service it uses comes or goes). Subscriptions are requested as
  fields (the car's vehicle signals are fields: their values come on subscribe) and come back by themselves when a
  service returns. One call per method is out at a time, the next held until its answer (the diagnostic gateway
  carries one request at a time); an `urgent` call (a STOP) goes out at once, before everything held. A call
  unanswered for `--call-timeout` (3 s) fails `no reply`; one to a service not seen within `--service-wait` (2 s), or
  gone, fails `not there`; one out when its service goes fails `lost`. Stops on EOF on stdin (the backend gone),
  SIGTERM or SIGINT; core-file limit 1 byte like the roller helper. Run by `tools/automations/` while easy exit is
  on. Written from the protocol doc and the workspace's car measurements; Comfort's helper is neither used nor copied.

**Why a second program, not the roller helper with a mode:** the backend runs each feature's helper only while that
feature is on and restarts it on its own (`lib/helper.js`), so the two must be two processes anyway; separate programs
keep a fault in one feature's transport (a crash, a hung vsomeip, a restart loop) from taking the other feature with
it, keep the roller helper's car-tested bytes unchanged (its sha256 is the same as before), and let each be
car-tested and crash-listed on its own. What they share is the build (one Makefile, image and vsomeip headers) and the
test setup, which is why both live in this folder.

## Build and test

On the Mac, with Docker (colima) running:

```
./build.sh          # build/libroller-remap-hook.so, build/roller-remap-helper, build/easy-exit-helper
./build.sh test-easy-exit  # only easy exit's helper and its test (quicker)
./build.sh test     # plus every test, then check-prebuilt
./build.sh prebuilt # rebuild and commit-ready: copies all three binaries to the prebuilt folders, writes SHA256SUMS
./build.sh check-prebuilt  # a fresh build must match the committed binaries and SHA256SUMS
```

**Prebuilt binaries.** The mgu-store installs binaries, it does not build them, so all three are committed:
`prebuilt/libroller-remap-hook.so` (the Store's preload tool `automations-roller-hook`, path in `../../mgu-repo.json`)
and `../../tools/automations/prebuilt/roller-remap-helper` and `easy-exit-helper` (packed with the backend).
`prebuilt/SHA256SUMS` lists all three. The build is reproducible (same sha256 from a fresh build folder), so `check-prebuilt` rebuilds into a
scratch folder and fails if a committed binary is stale; `./build.sh test` runs it last. After any source change:
`./build.sh prebuilt`, then commit the binaries and `SHA256SUMS` with it (`prebuilt/README.md`).

`build.sh` runs `make` in an Ubuntu 18.04 amd64 image (`docker/Dockerfile`: gcc 7.5, glibc 2.27, as the car),
with a time limit (`TEST_TIMEOUT`, default 600 s; each test has its own), `--rm`, and removes the container if
interrupted. `CAR_LIBS` (default `../../../temp/car-libs`, i.e. the workspace's `temp/car-libs`) must hold the car's
`libvsomeip3.so.3.1.34`, `libvsomeip3-cfg.so.3.1.34`, `libvsomeip3-sd.so.3.1.34`, `libvsomeip2.so`,
`libCommonAPI-SomeIP.so.3.1.12` and `mgu-inputgate.so` (not in git).

Tests (`make test`):
- `accel_test`: the acceleration curve (slow clicks 1, fast spin multiplied, caps, upward budget, reversal and pause
  reset, Off exact) and a replay of the visit-4 fast spin's timing (29 checks).
- `check-symbol`: the hook exports the car's mangled symbol and nothing else (2 checks).
- `hook_test` against a fake CommonAPI, three times: alone, preloaded before and after the car's
  `mgu-inputgate.so` (20 checks each).
- `helper_test.sh`: the helper against `fake_audiomanager` on the car's own libvsomeip3, including its
  core-file limit, `--accel` and the live `accel` command over stdin, and stdin left alone without
  `--control-stdin` (30 checks).
- `easy_exit_test.sh`: `easy-exit-helper` against `fake_car` (VehicleCondition `0x1531`, speed and brake `0xb519`
  with two methods, and the diagnostic gateway `0xf8a6` instance 128: method 1, then the module's answer as event
  `0x8001`; a reply delay, a silent mode, services stopped and offered again), on the car's own libvsomeip3:
  subscriptions answered and their values delivered, calls answered (and refused), diagnostic requests carried and
  answered, a STOP sent while a request is out and another held goes out before the held one, `no reply`, `not
  there`, a lost service reported (`down`, its calls failed) and back (`up`, values again without a new `sub`), bad
  lines, a second client beside it on the gateway (as Comfort's helper is on the car), EOF and SIGTERM (39 checks).

## Status

`easy-exit-helper`: bench-tested only (2026-12-15, `easy_exit_test.sh` 39/39); not yet run on the car (easy exit's
ticket 11, shadow mode, is its first car run).

Bench-tested (2026-12-12: 117/117 checks pass, plus `check-prebuilt`; 2026-12-14, levels off/low/medium: 121/121; 2026-12-15, with easy exit's helper: 160/160). Car-tested once by hand at visit 4
(2026-12-13): the hook loaded beside inputgate and the roller stepped the volume 1:1; acceleration was added after.
Installing through the mgu-store (`../../mgu-repo.json`, issue 11 in the workspace) was used at visit 5
(2026-12-14), with the acceleration; the hand install (`tools/automations/preload/`, `tools/automations/visit/`) is kept as files only.
