# Automations: app ↔ backend protocol

The contract between the **Automations app** (`apps/automations/`, the iDrive UI) and the **Automations backend** (`tools/automations/`, a root service). Both sides code against this file. Change it only together with both sides and their tests.

## Transport

- Unix stream socket **`/run/automations/ctl.sock`**, created by the backend, mode `0666` (the app runs under its own OAP uid).
- **Newline-delimited JSON**, UTF-8, one object per line, both ways.
- The app connects at start and **reconnects every 2 s** while the socket is missing or closed. Until it has a state, it shows the feature as unavailable (greyed out), never as off.
- Overrides for tests: `AUTOMATIONS_SOCKET` (both sides).

## Backend → app

On connect, and to every client after any change (coalesced, at most every 100 ms), the **whole state**:

```json
{"state":{"version":1,"master":{"enabled":true,"hookLoaded":true,"restartNeeded":false},"rollerRemap":{"enabled":true,"status":"active","detail":"","acceleration":"medium","accelerationApplied":"medium"}}}
```

| Field | Meaning |
|---|---|
| `master.enabled` | the **master switch**, persisted. Off: every automation stops at once, and the car behaves as stock right away (the loaded HMI hook passes everything on). Disables everything without uninstalling; to take the hook out of the HMI too, remove the hook ("Automations: roller hook") in the Store. The features' own settings are kept and come back when it is switched on again |
| `master.hookLoaded` | the HMI hook is loaded right now (`/proc/<HmiMain3D pid>/maps` lists `libroller-remap-hook.so`) |
| `master.restartNeeded` | `master.enabled && !master.hookLoaded`: on, but the hook isn't loaded yet (installed since the last head-unit start, or left out by its boot guard). Off with the hook loaded needs no restart: the hook passes everything on |
| `version` | protocol version, `1` |
| `rollerRemap.enabled` | the user's setting, persisted by the backend (survives restarts). Default off (service 0.1.2; 0.1.1 defaulted to on while the app couldn't open its page, and a settings file from it without this field still reads as on) |
| `rollerRemap.status` | what is actually happening, below |
| `rollerRemap.detail` | short English text for logs or a status line; may be empty |
| `rollerRemap.acceleration` | the user's acceleration level for the roller's volume steps, persisted: `off`, `low` or `medium` (default; also for a settings file without it or with an unknown level). Since service 0.1.2: `medium` is the curve picked on the car at visit 5, which 0.1.1 called `low`; `low` is gentler; there is no `high` (0.1.1's `low`, `medium` and `high` in a saved file read as `medium`). What each level does: `native/roller-remap/src/accel.h` and the workspace's `car-docs/steering-wheel-remap.md` |
| `rollerRemap.accelerationApplied` | the level the running helper last confirmed (its `acceleration LEVEL` log line), or `null` while no helper runs. Differs from `acceleration` only for the moment a change takes to reach the helper |

`status` values:

| Value | Meaning | App shows |
|---|---|---|
| `off` | disabled by the user; helper stopped, the roller does what BMW made it do | checkbox off |
| `master-off` | the master switch is off (the feature's own `enabled` is kept); helper stopped | checkbox greyed, showing the kept setting; status "Automations are off" |
| `starting` | enabled, helper starting or waiting for the AudioManager | checkbox on, status "Starting…" |
| `active` | enabled, helper running and the AudioManager available | checkbox on |
| `no-hook` | enabled, but the HMI hook isn't loaded (not installed, or turned off by the boot guard): the roller is unchanged | checkbox on, status "Needs a head-unit restart" |
| `error` | enabled, helper keeps failing (`detail` says why) | checkbox on, status "Not working" |

Replies to commands:

```json
{"ok":true,"id":7}
{"ok":false,"id":7,"error":"unknown feature"}
```

## App → backend

```json
{"cmd":"get","id":1}
{"cmd":"set","id":2,"feature":"rollerRemap","enabled":false}
{"cmd":"set","id":3,"feature":"master","enabled":false}
{"cmd":"set","id":4,"feature":"rollerRemap","acceleration":"low"}
```

- `id` is optional, echoed in the reply.
- `get` makes the backend send a fresh `state` line (and the reply).
- `set` changes the setting; the new `state` follows. Setting the current value is fine (`ok:true`).
- `set` of a feature while the master switch is off is refused: `ok:false`, `error:"master off"`.
- `master` takes only `enabled`; any other field is refused (`error:"master takes only enabled (not …)"`).
- `acceleration` (only with `rollerRemap`) sets the level; `enabled` may then be left out, or sent in the same line. A level other than the three: `ok:false`, `error:"acceleration must be one of off, low, medium"`. Allowed while the feature is off (kept for its next start).
- Unknown commands or features: `ok:false`, connection stays open. A line that isn't JSON: ignored and logged.

## Features

Every key of the state other than `version` and `master` is a **feature**, and `set`'s `feature` names one. In the
backend each feature is a module behind one interface (`tools/automations/lib/backend.js` says it), so the rules
below hold for every feature alike, and a new feature adds its own key and its own `set` fields without changing them:

- Its state is an object with at least `enabled` (the user's setting, persisted), `status` and `detail`; while the
  master switch is off, `status` is `master-off` and `detail` empty, whatever the feature would report.
- `set` with `enabled` (a boolean) and/or the feature's own fields (`rollerRemap`: `acceleration`). Fields the
  feature doesn't know are ignored; a line with neither is refused (`enabled must be true or false`). Checks run in
  this order: unknown feature, `enabled` not a boolean, the feature's own fields, nothing to set, master off.
- Its settings are a section of the same name in the backend's settings file.

## How the backend carries out the master switch

- **Off:** stops every feature's process (the roller helper), waits until all have stopped, then creates the flag file **`/var/opt/automations/hook-disabled`** (atomically; synced). The loaded hook passes everything on, because the helper is stopped.
- **On:** removes the flag file, starts the features that are enabled. If the hook isn't loaded yet, `rollerRemap` reports `no-hook` until the next head-unit start.
- **Whether the hook loads at boot** depends on how it was installed:
  - **From the Store** (the hook is the preload tool `automations-hook` of `mgu-repo.json`): the Store's own boot guard loads it whenever it is installed and its strikes allow; the flag file plays no part. Removing the hook in the Store takes it out at the next start.
  - **The hand install** (`tools/automations/visit/`, visit 4 only): its guard (`tools/automations/preload/guard.sh boot`) leaves the hook out while the flag file exists.
- A feature switched off leaves the hook loaded (switching it on again needs no restart).

## How the backend carries out `rollerRemap`

- **On:** runs `roller-remap-helper --accel <acceleration> --control-stdin` (`native/roller-remap/`) as a child process, restarts it with backoff if it exits. The helper listens on `/run/roller-remap/roller.sock`; the HMI hook sends roller turns there and steps the volume through it.
- **Acceleration changed while the helper runs:** the backend writes `accel <level>` to the helper's stdin; the helper switches at once (no restart) and logs `acceleration <level>`, which becomes `accelerationApplied`.
- **Off:** stops the helper (SIGTERM). Its socket disappears, and the HMI hook passes roller turns to the HMI again: **no HMI restart is needed either way.**
- **`no-hook`:** the hook is loaded when `/proc/<HmiMain3D pid>/maps` lists `libroller-remap-hook.so`.
