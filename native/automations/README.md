<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Native code

The three small C++ programs the Automations service needs to talk to the car:

| Program | What it does | Installed by the Store as |
|---|---|---|
| `libroller-remap-hook.so` | loaded into the iDrive's own UI process; passes each steering-wheel roller turn, and with the mute on each press, to the volume helper | **Automations: roller hook** (`automations-roller-hook`), optional; needs a head-unit restart |
| `roller-remap-helper` | turns each roller turn into a volume step, like the center-console knob, with the chosen acceleration, and a short press into a mute or unmute | part of the Automations service |
| `easy-exit-helper` | carries easy exit's messages to and from the car's seat and vehicle services | part of the Automations service |

The Store builds no native code, so the three binaries are committed ready-built (`prebuilt/`, and `tools/automations/prebuilt/` for the two helpers).

## Build and test

On the Mac, with Docker running and the car's own libraries in `CAR_LIBS` (copied from a car, not in git):

```
./build.sh          # build/libroller-remap-hook.so, build/roller-remap-helper, build/easy-exit-helper
./build.sh test-easy-exit  # only easy exit's helper and its test (quicker)
./build.sh test     # plus every test, then check-prebuilt
./build.sh prebuilt # rebuild and commit-ready: copies all three binaries to the prebuilt folders, writes SHA256SUMS
./build.sh check-prebuilt  # a fresh build must match the committed binaries and SHA256SUMS
```

**More:** how each program works, why there are two helpers, the build image, every test and what is car-tested are in [docs/automations-native.md](../../docs/automations-native.md).

## Versions of the roller hook

**0.2.0** (not yet tested on a car; works with any service, and the press needs service 0.4.7): the roller's press goes to the helper while "Roller press mutes" is on, and to the iDrive as before otherwise.
