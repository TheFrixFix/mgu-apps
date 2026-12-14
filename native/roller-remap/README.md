<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# roller-remap

The steering-wheel roller steps the volume exactly like the center-console knob (stage 1: volume only; the
roller press is untouched). Two pieces:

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

## Build and test

On the Mac, with Docker (colima) running:

```
./build.sh          # build/libroller-remap-hook.so, build/roller-remap-helper
./build.sh test     # plus every test, then check-prebuilt
./build.sh prebuilt # rebuild and commit-ready: copies both binaries to the prebuilt folders, writes SHA256SUMS
./build.sh check-prebuilt  # a fresh build must match the committed binaries and SHA256SUMS
```

**Prebuilt binaries.** The mgu-store installs binaries, it does not build them, so both are committed:
`prebuilt/libroller-remap-hook.so` (the Store's preload tool `automations-roller-hook`, path in `../../mgu-repo.json`)
and `../../tools/automations/prebuilt/roller-remap-helper` (packed with the backend). `prebuilt/SHA256SUMS` lists
both. The build is reproducible (same sha256 from a fresh build folder), so `check-prebuilt` rebuilds into a
scratch folder and fails if a committed binary is stale; `./build.sh test` runs it last. After any source change:
`./build.sh prebuilt`, then commit the two binaries and `SHA256SUMS` with it (`prebuilt/README.md`).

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

## Status

Bench-tested (2026-12-12: 117/117 checks pass, plus `check-prebuilt`; 2026-12-14, levels off/low/medium: 121/121). Car-tested once by hand at visit 4
(2026-12-13): the hook loaded beside inputgate and the roller stepped the volume 1:1; acceleration was added after.
Installing through the mgu-store (`../../mgu-repo.json`, issue 11 in the workspace) is bench-tested and planned for
visit 5; the hand install (`tools/automations/preload/`, `tools/automations/visit/`) is kept as files only.
