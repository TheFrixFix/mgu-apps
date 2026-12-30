# Automations: app ↔ backend protocol

The contract between the **Automations app** (`apps/automations/`, the iDrive UI) and the **Automations backend** (`tools/automations/`, a root service).
Both sides code against this file.
Change it only together with both sides and their tests (the lists that repeat its values, and the stand-ins for the car: `AGENTS.md`, "Kept in step by hand").

## Transport

- Unix stream socket **`/run/automations/ctl.sock`**, created by the backend, mode `0666` (the app runs under its own OAP uid).
- **Newline-delimited JSON**, UTF-8, one object per line, both ways.
- The app connects at start and **reconnects every 2 s** while the socket is missing or closed.
  Until it has a state, it shows the feature as unavailable (greyed out), never as off.
- Overrides for tests: `AUTOMATIONS_SOCKET` (both sides); `AUTOMATIONS_RECONNECT_MS` (the app's retry; its bench test uses 50 ms).

## Backend → app

On connect, and to every client after any change (coalesced, at most every 100 ms), the **whole state**:

```json
{"state":{"version":1,"master":{"enabled":true,"hookLoaded":true,"restartNeeded":false},"rollerRemap":{"enabled":true,"status":"active","detail":"","acceleration":"medium","accelerationApplied":"medium","doubleSteps":false,"pressMutes":false,"pressSupported":true},"easyExit":{"enabled":true,"status":"ready","detail":"","exitMode":"fixed","moveBack":"medium","saveAllAxes":false,"exitPosition":{"SLV":32800,"SHV":32500},"rearBlock":true,"returnIfMoved":true,"shadow":false,"passenger":{"enabled":false,"status":"off","detail":"","exitMode":"automatic","moveBack":"medium","saveAllAxes":false,"exitPosition":null,"rearBlock":true,"returnIfMoved":true}}}}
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
| `rollerRemap.acceleration` | the user's acceleration level for the roller's volume steps, persisted: `off`, `low` or `medium` (default; also for a settings file without it or with an unknown level). Since service 0.1.2: `medium` is the curve picked on the car at visit 5, which 0.1.1 called `low`; `low` is gentler; there is no `high` (0.1.1's `low`, `medium` and `high` in a saved file read as `medium`). What each level does: `native/automations/src/accel.h` and the workspace's `car-docs/steering-wheel-remap.md` |
| `rollerRemap.accelerationApplied` | the level the running helper last confirmed (its `acceleration LEVEL` log line), or `null` while no helper runs. Differs from `acceleration` only for the moment a change takes to reach the helper |
| `rollerRemap.doubleSteps` | two volume steps per roller click instead of one, persisted, default off (anything but `true` in the settings file reads as off). `acceleration` then adds less on top (`native/automations/src/accel.h`). A backend without the field is older: the app greys the row |
| `rollerRemap.pressMutes` | a short press of the roller mutes and unmutes, as a press of the volume knob does, persisted, default off (anything but `true` in the settings file reads as off). Works only while `rollerRemap.enabled`; kept while that is off. A backend without the field is older: the app greys the row |
| `rollerRemap.pressSupported` | the hook loaded in the HMI takes the roller's press (its version, read from its path in the HMI's maps, is 0.2.0 or later). `false` with an older hook, or none: the press stays stock whatever `pressMutes` says, and the volume works all the same with an older one |

| `easyExit.enabled` | the user's setting for easy exit, persisted. Default off; a settings file from before settings version 3 (service before easy exit) reads as off |
| `easyExit.status` | what easy exit is doing, below |
| `easyExit.detail` | short English text for logs; may be empty |
| `easyExit.exitMode` | where the exit takes the seat, persisted: `automatic` (default; fore-aft only, back by `moveBack`) or `fixed` (to `exitPosition`) |
| `easyExit.moveBack` | Automatic's amount, persisted: `little`, `medium` (default) or `max`: 100, 200 or 250 counts back (about 2, 4 and 5.5 s) |
| `easyExit.saveAllAxes` | persisted, default off: "save current position" stores fore-aft and height, or with this on all four axes (backrest and seat tilt too) |
| `easyExit.exitPosition` | the Fixed exit position, `{"SLV":…, "SHV":…}` (hall counts; with `LNV`, `SNV` when saved with `saveAllAxes`), or `null` while none is saved. Only `saveExitPosition` sets it |
| `easyExit.passenger` | the passenger seat's own settings, nested: `enabled` (default **off**; off for a file without the part, and for an invalid part), `exitMode`, `moveBack`, `saveAllAxes`, `exitPosition`, `rearBlock`, `returnIfMoved` (the passenger's own, as the driver's below but for the passenger seat and the rear-right belt; a part without them takes the top-level values once, when loaded); plus `status` and `detail` with the same values as `easyExit.status` / `detail`. `shadow` is shared. A backend without `easyExit.passenger` is older: the app greys out the Passenger seat row and its exit position rows; one whose `passenger` has no `rearBlock` / `returnIfMoved` is older too (its top-level ones act on both seats): the app greys out the passenger's two rows |
| `easyExit.rearBlock` | the driver's "Not with rear passengers", persisted, default on (the passenger's is `easyExit.passenger.rearBlock`, the same for its seat). Each rear belt blocks only the seat in front of it (rear-left the driver's, rear-right the passenger's), and only while that seat's own `rearBlock` is on. A belt heard buckled behind a seat is remembered for that seat until the next switch-on after the car was switched off, so the switch-off (driver) or unbuckling (passenger) moves that seat back nothing (`blocked`) even if the belt is unbuckled by then; a buckle during that seat's exit stops it, and the return's rearward hold and stop follow the belt heard buckled now |
| `easyExit.returnIfMoved` | the driver's "Return even if moved", persisted, default on (the passenger's is `easyExit.passenger.returnIfMoved`, the same for its seat). Off: the seat moved while out (its position, read as the return is about to start, is neither where the exit left it nor where the passenger/driver sat), or moved with the driver's seat switch during the return, stays where it was put, and the sitting position is dropped. A fold for rear access never counts as moved |
| `easyExit.shadow` | shadow mode, persisted, default **off**, a switch for development: only exactly `true` in a settings file of version 4 or newer turns it on; a missing or non-boolean value, a broken file and any file older than version 4 count as off (a backend before 0.4.8 had it on by default). In shadow mode easy exit runs its whole logic for both seats on the car's live signals with every motor command cut off between the core and the car helper, using a virtual seat per seat (driver and passenger) and its own shadow state file and log. Not shown in the app. Changing it is refused unless easy exit is already off for both seats (`enabled` false and `passenger.enabled` false) and no move of either seat runs, and never in a `set` with `enabled: true` or `passenger.enabled: true` |

`rollerRemap.status` values:

| Value | Meaning | App shows |
|---|---|---|
| `off` | disabled by the user; helper stopped, the roller does what BMW made it do | checkbox off |
| `master-off` | the master switch is off (the feature's own `enabled` is kept); helper stopped | checkbox greyed, showing the kept setting; status "Automations are off" |
| `starting` | enabled, helper starting or waiting for the AudioManager | checkbox on, status "Starting…" |
| `active` | enabled, helper running and the AudioManager available | checkbox on |
| `no-hook` | enabled, but the HMI hook isn't loaded (not installed, or turned off by the boot guard): the roller is unchanged | checkbox on, status "Needs a head-unit restart" |
| `error` | enabled, helper keeps failing (`detail` says why) | checkbox on, status "Not working" |

`easyExit.status` values (the core's states; the Disabled state has three reasons: `off`, `master-off`, `comfort`):

| Value | Meaning | App shows (the seat page's "Easy exit" row, after "Easy exit · ") |
|---|---|---|
| `off` | disabled by the user; its car helper stopped | checkbox off, no status |
| `master-off` | the master switch is off | checkbox greyed, "Automations are off" |
| `comfort` | Comfort's easy exit (the Seats app's) is on, whether ours is switched on or not: ours does nothing, its car helper is stopped, and switching it on is refused. Reported while the master switch is on | ours on: "Disabled: IterioDev Comfort's easy exit is on"; ours off: "IterioDev Comfort's easy exit is on" (why switching it on is refused) |
| `starting` | on; the car helper is starting or hasn't confirmed its subscriptions yet | "Starting…" |
| `error` | on; the car helper keeps failing: three failed runs in a row before the car confirmed its subscriptions, or its binary missing (`detail`: the exit code and its last stderr line). Reported by the backend's shell around the core, over any state the core is in (not over `off` or `comfort`); the helper keeps being restarted with backoff, and the status goes back to the core's once the subscriptions are confirmed | "Not working" |
| `ready` | on, waiting: switching the car off while it stands in P moves the seat back, and so does being unbuckled with the driver's door open in P with the car on or a remote start active | "Ready" |
| `blocked` | on; the last switch-off, or the last unbuckling with the door open, moved nothing because of `rearBlock` (`detail` `rear passenger`): the rear-left belt was heard buckled now or remembered from during the drive. Until the next switch-on, switch-off or such unbuckling | "Blocked: rear passenger" |
| `exiting` | the seat is moving back | "Moving out" |
| `out` | the seat is in its exit position (the sitting position is kept); also after a backend restart or head-unit reboot while out, without moving the seat. `detail` `rear passenger`: the rear belt behind the seat buckled during the exit and stopped it part way; `returns at the next standstill`: a rearward part of the return was left, and it runs when the car stands again; `returns when the door shuts`: the driver buckled or switched on with the door open, and the seat returns when it shuts; `buckle again`: nothing new will return the seat, but unbuckling and buckling will (a level: it goes away as soon as it stops holding). An app that doesn't know a detail shows plain "Out" | "Out", or "Out, stopped: rear passenger", or "Out, returns when the door shuts", or "Out: unbuckle and buckle to return" |
| `returning` | the seat is moving back to where the driver sat | "Returning" |
| `fault` | three moves in a row failed (`detail`: the last reason, e.g. `session: no answer`); no automatic move until the next switch-on, which clears it (to `out` if a sitting position is kept) | "Fault: " and the reason |

The same values apply to `easyExit.passenger.status` / `detail` for the passenger seat (with the `master-off` of the master switch in both parts).
Passenger-specific reasons: `off` / `master-off` / `comfort` as above; `ready` means the passenger seat is waiting for its belt to be heard buckled then unbuckled while occupied and standing; `exiting` after that unbuckling (the car may be on or off); `out` keeps the passenger's sitting position; `returning` on a new buckle with the passenger door shut; `blocked` when the rear-right belt blocks the passenger at the standing check (no exit; an empty or unheard occupancy there drops the wait with no exit and the status stays `ready`); `fault` after three passenger move failures, cleared by a switch-on (or switching the passenger seat off and on).
The driver's status (top-level `easyExit.status`) still reports `exiting`/`out` only for the driver's seat.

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
{"cmd":"set","id":14,"feature":"rollerRemap","doubleSteps":true}
{"cmd":"set","id":15,"feature":"rollerRemap","pressMutes":true}
{"cmd":"set","id":5,"feature":"easyExit","enabled":true}
{"cmd":"set","id":6,"feature":"easyExit","exitMode":"fixed"}
{"cmd":"set","id":7,"feature":"easyExit","moveBack":"max","saveAllAxes":true}
{"cmd":"set","id":9,"feature":"easyExit","rearBlock":false}
{"cmd":"set","id":10,"feature":"easyExit","shadow":true}
{"cmd":"set","id":11,"feature":"easyExit","passenger":{"enabled":true,"exitMode":"fixed","saveAllAxes":false}}
{"cmd":"set","id":13,"feature":"easyExit","passenger":{"rearBlock":false,"returnIfMoved":true}}
{"cmd":"saveExitPosition","id":8,"seat":"driver"}
{"cmd":"saveExitPosition","id":12,"seat":"passenger"}
```

- `id` is optional, echoed in the reply.
- `get` makes the backend send a fresh `state` line (and the reply).
- `set` changes the setting; the new `state` follows.
  Setting the current value is fine (`ok:true`).
- `set` of a feature while the master switch is off is refused: `ok:false`, `error:"master off"`.
- `set` of `easyExit` with `enabled: true` while Comfort's easy exit is on is refused: `ok:false`, `error:"Comfort's easy exit is on"` (the setting stays as it was; other fields in the same line aren't set).
- `master` takes only `enabled`; any other field is refused (`error:"master takes only enabled (not …)"`).
- `acceleration` (only with `rollerRemap`) sets the level; `enabled` may then be left out, or sent in the same line.
  A level other than the three: `ok:false`, `error:"acceleration must be one of off, low, medium"`.
  Allowed while the feature is off (kept for its next start).
- `doubleSteps` (only with `rollerRemap`) sets the steps per click, by the same rules; not a boolean: `ok:false`, `error:"doubleSteps must be true or false"`.
- `pressMutes` (only with `rollerRemap`) sets whether the press mutes, by the same rules: `error:"pressMutes must be true or false"`.
- `exitMode`, `moveBack`, `saveAllAxes`, `rearBlock`, `returnIfMoved`, `shadow` (only with `easyExit`) set those settings for the driver (`shadow`: shared), alone or together, with or without `enabled`; `passenger` is an object with the passenger seat's own `enabled`, `exitMode`, `moveBack`, `saveAllAxes`, `rearBlock`, `returnIfMoved`, any of them alone or together (its `enabled` is off by default, also for an older file).
  A top-level `rearBlock` or `returnIfMoved` (as an older app sends) sets the driver's only.
  A value other than the listed ones: `ok:false`, `error:"exitMode must be one of fixed, automatic"` (`moveBack must be one of little, medium, max`, `saveAllAxes must be true or false`, `rearBlock must be true or false`, `returnIfMoved must be true or false`, `shadow must be true or false`; passenger fields use `passenger.exitMode must be …`, `passenger.rearBlock must be true or false`, etc.).
  `exitPosition` and `passenger.exitPosition` are refused (`exitPosition is saved from the seat (saveExitPosition), not set` / `passenger.exitPosition is saved from the seat (saveExitPosition), not set`).
  Allowed while that seat is off.
  Changing `shadow` is refused unless easy exit is already off for both seats (`enabled` false and `passenger.enabled` false) and no move of either seat is running: `error:"shadow can be changed only while easy exit is off (both seats) and no move is running"`; a `set` that changes `shadow` and has `enabled: true` or `passenger.enabled: true` is refused too: `error:"shadow can be changed only while easy exit is off, not with enabled true"`.
  Setting the current value is fine.
  An invalid passenger value never turns the passenger seat on.
- `saveExitPosition` ("Save as exit position") takes `seat`: `"driver"` (the default when absent, so an older app keeps working) or `"passenger"`.
  The backend reads that seat and stores fore-aft and height (all four axes with that seat's `saveAllAxes`) as that seat's `exitPosition`: `easyExit.exitPosition` for the driver or `easyExit.passenger.exitPosition` for the passenger; the reply comes once that is done (about 0.2 s), then the new state.
  Refused while the master switch is off (`master off`), while that seat's easy exit is off (`easy exit is off` / `passenger easy exit is off`; the car helper runs only while at least one seat is on), before the car helper is ready (`the car helper is not ready`), while either seat moves (`the seat is moving`), for an unknown seat (`unknown seat`) or when the seat module doesn't answer (`the seat module did not answer: …`).
  Saving doesn't change `exitMode`.
  The patch returned when the seat answers is built from the settings as they are at that moment, not as they were when the save was asked for: a setting changed while the seat was read (for example the passenger seat switched off) is kept, and the answer cannot put old values or the old `enabled` back.
- Unknown commands or features: `ok:false`, connection stays open.
  A line that isn't JSON: ignored and logged.

## Features

Every key of the state other than `version` and `master` is a **feature**, and `set`'s `feature` names one.
In the backend each feature is a module behind one interface (`tools/automations/lib/backend.js` says it), so the rules below hold for every feature alike, and a new feature adds its own key and its own `set` fields without changing them:

- Its state is an object with at least `enabled` (the user's setting, persisted), `status` and `detail`; while the master switch is off, `status` is `master-off` and `detail` empty, whatever the feature would report.
- `set` with `enabled` (a boolean) and/or the feature's own fields (`rollerRemap`: `acceleration`, `doubleSteps`, `pressMutes`).
  Fields the feature doesn't know are ignored; a line with neither is refused (`enabled must be true or false`).
  Checks run in this order: unknown feature, `enabled` not a boolean, the feature's own fields, nothing to set, master off.
- Its settings are a section of the same name in the backend's settings file.

## How the backend carries out the master switch

- **Off:** stops every feature's process (the roller helper; easy exit's car helper once a running seat move has been STOPped), waits until all have stopped, then creates the flag file **`/var/opt/automations/hook-disabled`** (atomically; synced).
  The loaded hook passes everything on, because the helper is stopped.
- **On:** removes the flag file, starts the features that are enabled.
  If the hook isn't loaded yet, `rollerRemap` reports `no-hook` until the next head-unit start.
- **Whether the hook loads at boot** depends on how it was installed:
  - **From the Store** (the hook is the preload tool `automations-roller-hook` of `mgu-repo.json`): the Store's own boot guard loads it whenever it is installed and its strikes allow; the flag file plays no part.
    Removing the hook in the Store takes it out at the next start.
  - **The hand install** (`tools/automations/visit/`, visit 4 only): its guard (`tools/automations/preload/guard.sh boot`) leaves the hook out while the flag file exists.
- A feature switched off leaves the hook loaded (switching it on again needs no restart).

## How the backend carries out `rollerRemap`

- **On:** runs `roller-remap-helper --accel <acceleration> --control-stdin` (`native/automations/`), with `--double` while `doubleSteps` is on and `--mute` while `pressMutes` is, as a child process, restarts it with backoff if it exits.
  The helper listens on `/run/roller-remap/roller.sock`; the HMI hook sends roller turns there and steps the volume through it.
  With `--mute` it also listens on `/run/roller-remap/roller.sock.press`, where the hook sends the roller's presses; without that socket the hook leaves the press to the HMI.
- **Acceleration changed while the helper runs:** the backend writes `accel <level>` to the helper's stdin; the helper switches at once (no restart) and logs `acceleration <level>`, which becomes `accelerationApplied`.
  `doubleSteps` likewise: `double on` or `double off`, logged as `double steps on` or `double steps off`, and `pressMutes`: `mute on` or `mute off`, logged as `press mutes on` or `press mutes off`.
- **Off:** stops the helper (SIGTERM).
  Its sockets disappear, and the HMI hook passes roller turns and presses to the HMI again: **no HMI restart is needed either way.**
- **`no-hook`:** the hook is loaded when `/proc/<HmiMain3D pid>/maps` lists `libroller-remap-hook.so`.
- **Roller log:** `/var/opt/automations/roller.log` (`AUTOMATIONS_ROLLER_LOG`, default beside `settings.json`), removed with the tool.
  - Appended, one ISO wall-clock time and the entry per line, rotated at 64 KB to one `.1` file.
  - Entries: the helper's guard lines as it wrote them (`roller-remap-helper: turn ignored: value 0x.. (+N click(s)), more than 10`, `roller-remap-helper: turn limited: +N click(s) passed as +M, upward burst`, either with `; K more not logged` when the helper held lines back within its once-a-second limit), and the helper's phases: `helper: starting (pid N)`, `helper: stopped (<exit code or signal>)`, `helper: backoff (<reason>; restart in N ms, failure K)`.
  - Lines that can't be written while the disk is read-only around a sleep are kept in memory and written later, as for the decision log (below).

## How the backend carries out `easyExit`

What easy exit does (when a seat moves out and back, and what stops it) is the feature's behaviour, not part of this contract.
A client needs the settings and statuses above; this section adds the facts a second implementation needs to talk to the same car and keep the same files.

- **On:** the backend runs one car helper (`easy-exit-helper` beside `automations.js`, our own SOME/IP transport from `native/automations/`; `AUTOMATIONS_EASY_EXIT_HELPER` overrides the path) while either seat's easy exit is on.
  It speaks the line protocol below, and feeds easy exit's pure core (`tools/automations/lib/easy-exit/core.js`), which runs one state machine per seat.
- **Seat modules:** the driver's seat is unit `0x6D`, the passenger's `0x6E`, both reached through the diagnostic gateway (below).
  Both answer the same requests with the same four axes (`SLV` fore-aft, `SHV` height, `LNV` backrest, `SNV` tilt), at about the same speeds and coast; the frames are in `tools/automations/lib/easy-exit/protocol.js`.
  No request goes to `0x6E` while the passenger seat is off.
- **What the gateway and the modules allow:**
  - The gateway does not queue: a request sent while an earlier one is unanswered is dropped silently (car-tested at visit 6).
    So both seats share one queue with one request out at a time, STOPs included, and each answer is matched to its request's unit.
  - Reads answer in 120-210 ms and motor jobs in up to about 300 ms; a STOP can take 2.8 s under load.
    A STOP waits for the answer in flight (or 500 ms), goes ahead of everything queued for both seats, and is resent every 700 ms until answered or 4 s have passed.
  - A module stops a motor by itself 3 s after its last motor job, so a running job is re-sent well inside that.
  - Three motors at once stall the backrest: at most two run at once.
  - A module may answer "response pending" (NRC `0x78`) again and again, so every move has an overall deadline.
- **What the car sends, as the core reads it:**
  - VehicleCondition: auto start/stop keeps it at driving, and a remote start keeps it at standby.
  - The car repeats the gear every ~0.5-0.7 s (at most 1.05 s seen), and sends the speed every 20 ms while rolling and a final 0, then nothing while it stands.
  - Engine speed reads 0 while the car rolls with the engine stopped, so the core never uses it.
  - The remote-start value comes only on subscribe and on change; on the car the driver's brake+start arrived about 0.6 s before it cleared.
  - The head unit's monotonic clock pauses while it sleeps and `/proc/uptime` counts the sleep, so their difference grows by the sleep's length; the backend reads `/proc/uptime` with every input and hands it to the core as `boot` (ms).
    The car steps the wall clock by whole seconds, after a wake (seen 0.3-6.4 s later) and with no sleep at all, so the wall clock against the monotonic one is no proof of a sleep.
  - The car has no rear occupancy sensor: a rear passenger who isn't belted can't be seen.
  - A front backrest fold shows in the Check Control list (`0xB51B` `0x801c`) only while the car is on: after a switch-off the list carries no fold.
    There a fold shows only as the seat driving fore-aft forward by itself, starting about 5 s after the fold, and a module's own drive overrides a STOP until it ends.
  - The seat module's own fore-aft position (`0xB512` `0x800a` / `0x8007`) comes about once a second while the seat moves, on or off; it is how a module's own drive after a fold is seen with the car off.
    Easy exit's own jobs show in it too.
    The driver's byte 1 is one step per 5 fore-aft counts, 0 at 32788 (measured).
  - **About 60 s after a switch-off the car stops sending the gear and the belts**, whoever is subscribed and since when; the doors go on every 5 s.
    VehicleCondition's byte 0 goes to `00` 1.8-1.9 s before the last belts message, while byte 5 keeps its value (`05` or `03`).
    A belt fastened or opened in the silence is not reported, and a subscription made in it gets one first value and no more.
    When something wakes the car (seen: an unlock, a remote start, the passenger's door, a switch-on, and a few with no cause in the capture; not a belt, nor the driver's door at one stop), byte 0 comes back, the gear within 0.1 s, the belts within about 0.3 s (once 1.1 s): all 3 first, then their values.
    With nothing more happening it stops again 12-14 s later (once 63 s, after an unlock).
  - The fold ID goes away 0.6-1.6 s before the module's first position event of its drive back after the raise.
  - A fold for rear access returns the seat exactly, or (seen after two exits) to the fore-aft position from before the exit; the height came back with it once and stayed up once.
  - The car's own memory recall after a driver-profile change moves the seat to the new profile's position.
- **Shadow mode** (`easyExit.shadow`, off by default, both seats; a switch for development, not in the app): the core runs unchanged on the car's live signals, but every line it sends goes through one allowlist (`lib/easy-exit/shadow.js`) before the helper.
  - Passes: `sub` lines, and gateway calls that decode exactly to the position read (`22 d7 02`) or either session (`10 03`, `10 01`), to a seat's module that is on or was switched off while a move of it is still ending.
    A passenger seat that was never on sends nothing to `0x6E`.
  - Answered, never sent: motor jobs and STOPs of either seat (exact `2e d7 08 <axis> <dir> <pwm>` calls, with the STOP's optional `urgent`).
    A virtual seat per seat answers them in the real wire format (`ok <id> 00000001`, then the gateway event about 200 ms later) and moves a per-axis offset from the real seat at the speeds of `motion.js` and `sim-car.js`, with coast and the module's own 3 s stop.
    It knows no end stops or obstructions.
  - Blocked: everything else (malformed lines, another unit, an unknown request, `urgent` except on a STOP), logged loudly and answered `error <id> …` when it has an id.
  - Real position answers get that seat's offset added before the core sees them, so real seat movement still shows through; every other helper line passes unchanged.
  - While the helper is down, motor jobs and STOPs are dropped and logged as in live mode, with no answer and no virtual movement; a helper restart mid-move is left to the core, as in live mode.
  - `saveExitPosition` saves the real position (the virtual offset removed).
  - Its state file is `/var/opt/automations/easy-exit-shadow.json` (`AUTOMATIONS_EASY_EXIT_SHADOW_STATE`, default beside `easy-exit.json`): the core's saved state and both virtual offsets.
    A file from before the passenger seat has a flat driver offset and loads as the driver's with the passenger off.
    The real `easy-exit.json` is never read, written or deleted in shadow mode.
  - Changing `shadow` re-initialises the core from the other file; going back to real mode deletes the shadow file, and so does a service start in real mode (a missing file is fine).
    A seat's offset is reset to 0 before saving once its saved state has no sitting position.
  - To turn it on or off: with both seats' easy exit off and no move running, `set` `easyExit.shadow` to `true` or `false` (never in the same `set` as `enabled: true` or `passenger.enabled: true`), then switch easy exit on.
- **Decision log** (both modes): `/var/opt/automations/easy-exit.log` (`AUTOMATIONS_EASY_EXIT_LOG`, default beside `easy-exit.json`).
  - Appended, one ISO wall-clock line per entry, rotated at 256 KB to one `.1` file.
  - Entries: `service start` with `mode shadow` or `mode live` and the service version; mode changes; every core log line; every status change; motor job sequences (axis, direction, start, STOP, positions; repeats summarised) with `would send` (shadow), `sent` (live) or `not sent: helper down`; the real position at the start and end of each move (shadow mode adds the virtual one).
  - Changes of the deciding car signals, never periodic repeats: condition, gear, speed across 0.5 km/h, the four belts, the passenger occupancy, both doors, remote start, parking brake, and each seat switch (`signal seat switch held: <switchText>`, `released`, `unknown: <switchText>`).
  - Every passenger entry has the prefix `passenger: `, and the signal lines name the seat (`signal belt rear-right …`, `signal door passenger …`).
  - Entries are buffered while a move of either seat runs, and written once both have ended.
  - The car remounts its disk read-only just before it sleeps and writable again 0.6-0.9 s after it wakes: lines that can't be written are kept in memory (at most 200, the oldest dropped with a note saying how many) and written in order with their original times before the next line that can be written.
    No timer retries them, and the warning is logged once per failure period.
  - In live mode a line goes to the helper before anything is logged, and a failing logger can't delay a STOP.
- **Saved state:** `/var/opt/automations/easy-exit.json` (`AUTOMATIONS_EASY_EXIT_STATE`), written atomically (temp file, fsync, rename), deleted when there is nothing to keep.
  - Keys: `automatic` (`true` once gear P has been seen), `rearBelt` (`true` while the rear-left belt is remembered), `sitting` and `out` (positions per axis, while the driver's seat is out), `profile` (the known driver profile number heard when the exit started; absent when none was heard), and `passenger: { sitting, out, rearBelt }` for the passenger's seat; only keys with values are written.
  - It changes a few times per drive: when a seat's exit ends, when a stopped return leaves the seat elsewhere, when a seat's return finishes or its sitting position is dropped, when a rear belt memory is set or cleared, and once when gear P is first seen.
    It is never written during a move of either seat.
  - Older files: one without `rearBelt` or `profile` reads as not remembered; one without `passenger` (from before the passenger seat) loads as the driver's with the passenger off; a passenger part that isn't complete and valid (`sitting` and `out` together, or neither) is ignored; a file that makes no sense is ignored.
  - At start each seat with `sitting` and `out` comes back as `out`, without moving.
    The driver's seat is then checked with one position read (`22 d7 02`) after the subscriptions are answered, as it is whenever its easy exit comes back on while Out; status `out` has no detail until it answers.
    A check that doesn't keep Out drops `sitting`, `out` and `profile` and rewrites the file.
- **Off:** stops a running move (STOP), then the helper.
- **Disabled by the master switch or Comfort's easy exit:** the helper stops once both seats' STOPs are answered and confirmed (5 s at most).
- **Comfort's easy exit:** while the master switch is on, the backend reads `settings.easyExit` in Comfort's `/var/opt/iteriodev-comfort/data.json` (`AUTOMATIONS_COMFORT_DATA`) at start and every 2 s; the poll stops while the master switch is off.
  Whenever the poll starts again, and after a re-initialisation, it reads the file afresh and feeds the value to the core.
  It is on unless exactly `false`: a missing or unreadable file, or one that isn't JSON, is on; with no `/var/opt/iteriodev-comfort` folder Comfort isn't installed, and it is off.
  Comfort may stay installed; only its easy exit has to be off (Seats app).
  Details: `docs/automations-backend.md`, "Comfort's easy exit".
- **Settings:** `easyExit: { "enabled": bool, "exitMode", "moveBack", "saveAllAxes", "exitPosition", "passenger": { "enabled": bool, "exitMode", "moveBack", "saveAllAxes", "exitPosition", "rearBlock", "returnIfMoved" }, "rearBlock", "returnIfMoved", "shadow" }` in `settings.json`, settings version 4.
  A missing or unknown value reads as its default; `shadow` is off unless exactly `true` in a file of version 4 or newer: an older file reads it as off whatever it holds, and the service log says `settings: version <n> file: easy exit shadow mode turned off` when that changed a saved `true`; `passenger.enabled` defaults to off; an invalid passenger part falls back to the whole passenger part off with defaults.
  The top-level `rearBlock` and `returnIfMoved` are the driver's; `shadow` is shared by both seats.
  A passenger part without its own `rearBlock` or `returnIfMoved` (or an invalid part) takes the top-level value as loaded, and the next write saves it in the part, so from then on the two are independent.
  A backend from before the split ignores the passenger's two keys and uses the top-level ones for both seats.
  It keeps them in the file unchanged, so after going back and forth the passenger gets the value it had before going back, not one set meanwhile.

## Easy exit: the helper's line protocol

Between the backend and its car helper: the helper's **stdin** takes requests, its **stdout** carries answers and events, one per line; its stderr is for log lines only.
IDs are hex with `0x`; payloads hex without, `-` for empty.
Every request has a decimal id, repeated in its answer; answers may come in any order, events at any time between.

| Backend → helper | Answer |
|---|---|
| `sub <id> <svc> <inst> <major> <eventgroup> <event>...` | `ok <id>` once subscribed (current values then follow as events), or `error <id> <text>` |
| `call <id> <svc> <inst> <method> <major> <hex\|-> [urgent]` | `ok <id> <reply hex\|->` or `error <id> <text>` (`error <id> service 0xb513.1 not there`, `no reply`) |

| Helper → backend (unasked) | |
|---|---|
| `ev <svc> <event> <hex>` | an event, e.g. `ev 0x1531 0x8002 0a001112020a02` (`-` for an empty payload) |
| `up <svc> <inst>` / `down <svc> <inst>` | a service the helper uses (subscribed or called) came / went, e.g. `down 0xf8a6 128`. Only a service that was there is reported gone. The core ignores both today |

- **`urgent`:** the helper still sends this call before every request it still holds, and the word stays in the protocol (the native helper and shadow mode know it).
  The core no longer sends a STOP beside a diagnostic call in flight: link.js waits for that call's answer (or 500 ms) and sends the STOP (`urgent`) one at a time, so the gateway does not drop it; the helper's urgent rule then puts it ahead of anything else the helper holds.
- **What the helper holds:** one call per method (service, instance, method) is out at a time; the next waits for its answer, in arrival order (the gateway carries one request at a time).
  A call to a service not seen yet waits for it up to 2 s.
  An urgent call waits for neither: if one arrives it goes out at once, beside the one out.
  The core keeps at most one diagnostic gateway call out, so a STOP sent as urgent waits in the core for the answer in flight (or its short bound) first.
- **Errors from the native helper** (`easy-exit-helper`): `no reply` (no answer within 3 s; the next held call then goes), `service 0xf8a6.128 not there` (not seen within 2 s, or gone: at once), `service 0xf8a6.128 lost` (it went while the call was out), `return code 0x01` (the service answered with an error), `bad call: …`, `bad sub: …`, `unknown request: …`, `subscription refused (0x07)`.
  A line without a decimal id is logged and dropped.
- **Subscriptions** are answered `ok` once the subscription is acknowledged or its first value comes, whichever is first; a service not there yet keeps the `sub` waiting (no timeout).
  When a service goes and comes back, the helper subscribes again by itself and the fields' current values come as events; no new `sub` is needed.
- **The helper stops** on EOF on stdin (the backend gone), SIGTERM or SIGINT, exit code 0.
- **The seat module** is reached through the diagnostic gateway: `call <id> 0xf8a6 128 1 1 <request>` (the `ok` only says the request went out), the module's answer comes as `ev 0xf8a6 0x8001 <answer>`.
  The core keeps one diagnostic request in flight (a STOP goes out after the answer in flight or a 500 ms bound, and is resent every 700 ms until answered or a 4 s overall bound) and matches answers by unit, service and echoed bytes.
  The gateway does not queue: a request sent while an earlier one is unanswered is dropped silently.
  Frames: `tools/automations/lib/easy-exit/protocol.js`, and the workspace's `car-docs/seat-module.md`.
- **What the core subscribes to:** `0x1531 1 1 2 0x8002` (VehicleCondition in byte 5: `08` ready to drive, `0a` driving, `0c` ending, `05` residing, `03` standby), `0x1536 1 1 4 0x8004` (gear, byte 0: 3 is P), `0xb519 1 1 1 0x8008 0x803e` (speed: bytes 0-1 big-endian / 64 km/h, `ffff` unknown; parking brake), `0x3530 1 1 1 0x8001` (belts, 7 bytes or more: CRC in byte 0, alive counter in byte 1 bits 0-3 with 15 unavailable, then bits 0-1 of byte 2 the driver, byte 3 the passenger, byte 4 rear-left, byte 5 rear-right: 0 unbuckled, 1 buckled, 2 no seat fitted, 3 unknown; byte 3 bits 2-4 the passenger occupancy: 3 occupied, 0 empty, 4 no sensor; a bad CRC or an unavailable counter makes them all unknown), `0x5530 1 1 1 0x8001` (doors: the driver's in byte 2, the passenger's in byte 3, 1 open, 0 shut), `0xb538 1 1 1 0x8016` (park functions: byte 5 = 2 while a remote start is active), `0xb512 1 1 1 0x8017 0x8015 0x800a 0x8007` (**optional**, one subscription for the service's event group; `0x800a` and `0x8007` are the seat module's own positions, driver and passenger: 5 bytes, byte 0 backrest tilt, byte 1 fore-aft (rises as the seat goes forward), bytes 2-4 `ff`; the first value comes on subscribe, then about once a second while the seat moves; a change of byte 1 counts as the module moving the seat, shorter payloads are ignored; `0x8017` and `0x8015` are both seat switch signals, 15 bytes with the same layout: byte 0 fore-aft (`01` forward, `02` rearward), byte 1 height (`01` up, `02` down), byte 2 backrest (`01` forward, `02` back), byte 3 tilt (`01` up, `02` down), `00` at release, byte 9 memory button (`01` memory 1, `02` memory 2; driver only, `0x8015` has none); any non-zero byte 0-3 or 9 is held, bytes 4-8 all `00` with those zero is released, a non-zero byte 4-8 alone is unknown, bytes 10-14 ignored, short payloads ignored; refused or never answered, easy exit still becomes ready and works with the position fallback, logging a refusal, and a return does not wait for the module's own moves; the switch layout is the one the car sent for every switch of both seats), `0xb51b 1 1 1 0x801c` (**optional**; the active Check Control messages: bytes 2-3, 4-5 and 6-7 are message IDs, big-endian, `fffe` empty; `0117` is the driver's backrest folded, `0118` the passenger's; payloads under 8 bytes are ignored; never heard counts as not folded; the car stops updating the list once off, so a list heard while VehicleCondition is not ready or driving is ignored, and a switch-off counts a heard fold as gone; refused or never answered, easy exit still becomes ready, logging a refusal, and a fold is not heard), `0x100b 1 1 4 0x8004` (**optional**; the active driver profile number, byte 0: 0-6 users, 10 guest, 14 default, 15 none; the first value comes on subscribe; an empty payload changes nothing; refused or never answered, easy exit still becomes ready and a profile change is not seen), `0xf8a6 128 1 1 0x8001` (the gateway's answers).
- Close to `hmictl serve`'s lines (the workspace bench speaks those), plus request ids and `urgent`.
- The process ending counts as every request failing; the backend restarts it with backoff and subscribes again.
