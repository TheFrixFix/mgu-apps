<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Prebuilt native programs (for the Store)

The mgu-store builds no native code: a tool in a repo tree installs committed programs (`docs/PUBLISHING.md` of
robertnisipeanu/mgu-store, "Tools in a repo tree"). So the three programs are committed, each where its Store
component takes it from:

| File | Store component (`mgu-repo.json`) | Installed as |
|---|---|---|
| `native/roller-remap/prebuilt/libroller-remap-hook.so` (this folder) | `automations-roller-hook`, a preload tool (its folder is this one; the Store takes only the library from it) | `/var/opt/automations-roller-hook/current/libroller-remap-hook.so` |
| `tools/automations/prebuilt/roller-remap-helper` | `automations` (`tools/automations/component.json`; a tool takes files from its own folder only) | `/var/opt/automations/current/roller-remap-helper` |
| `tools/automations/prebuilt/easy-exit-helper` | `automations`, as above | `/var/opt/automations/current/easy-exit-helper` |

Their sha256 are in `SHA256SUMS` (paths from the repo root: `shasum -a 256 -c native/roller-remap/prebuilt/SHA256SUMS`).

## Rebuilding

From `native/roller-remap/`, with Docker running and the car's libraries in `CAR_LIBS` (see `../README.md`):

```
./build.sh prebuilt          # build, copy the hook here and both helpers to tools/automations/prebuilt/, write SHA256SUMS
./build.sh check-prebuilt    # a fresh build must give exactly the committed bytes (also the last step of ./build.sh test)
```

The build is reproducible (the same sources and image give the same bytes; `check-prebuilt` builds in an empty folder
inside the container), so `check-prebuilt` fails whenever a source changed and the programs were not rebuilt. Commit
the programs and `SHA256SUMS` together with the source change.
