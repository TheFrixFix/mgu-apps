# Automations: app ↔ backend protocol

The contract between the **Automations app** (`apps/automations/`, the iDrive UI) and the **Automations backend** (`tools/automations/`, a root service). Both sides code against this file. Change it only together with both sides and their tests (the lists that repeat its values, and the stand-ins for the car: `tools/automations/README.md`, "Kept in step by hand").

## Transport

- Unix stream socket **`/run/automations/ctl.sock`**, created by the backend, mode `0666` (the app runs under its own OAP uid).
- **Newline-delimited JSON**, UTF-8, one object per line, both ways.
- The app connects at start and **reconnects every 2 s** while the socket is missing or closed. Until it has a state, it shows the feature as unavailable (greyed out), never as off.
- Overrides for tests: `AUTOMATIONS_SOCKET` (both sides); `AUTOMATIONS_RECONNECT_MS` (the app's retry; its bench test uses 50 ms).

## Backend → app

On connect, and to every client after any change (coalesced, at most every 100 ms), the **whole state**:

```json
{"state":{"version":1,"master":{"enabled":true,"hookLoaded":true,"restartNeeded":false},"rollerRemap":{"enabled":true,"status":"active","detail":"","acceleration":"medium","accelerationApplied":"medium"},"easyExit":{"enabled":true,"status":"ready","detail":"","exitMode":"fixed","moveBack":"medium","saveAllAxes":false,"exitPosition":{"SLV":32800,"SHV":32500},"rearBlock":true,"returnIfMoved":true,"shadow":true,"passenger":{"enabled":false,"status":"off","detail":"","exitMode":"automatic","moveBack":"medium","saveAllAxes":false,"exitPosition":null}}}}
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

| `easyExit.enabled` | the user's setting for easy exit, persisted. Default off; a settings file from before settings version 3 (service before easy exit) reads as off |
| `easyExit.status` | what easy exit is doing, below |
| `easyExit.detail` | short English text for logs; may be empty |
| `easyExit.exitMode` | where the exit takes the seat, persisted: `automatic` (default; fore-aft only, back by `moveBack`) or `fixed` (to `exitPosition`) |
| `easyExit.moveBack` | Automatic's amount, persisted: `little`, `medium` (default) or `max`: 100, 200 or 250 counts back (about 2, 4 and 5.5 s) |
| `easyExit.saveAllAxes` | persisted, default off: "save current position" stores fore-aft and height, or with this on all four axes (backrest and seat tilt too) |
| `easyExit.exitPosition` | the Fixed exit position, `{"SLV":…, "SHV":…}` (hall counts; with `LNV`, `SNV` when saved with `saveAllAxes`), or `null` while none is saved. Only `saveExitPosition` sets it |
| `easyExit.passenger` | the passenger seat's own settings, nested: `enabled` (default **off**; off for a file without the part, and for an invalid part), `exitMode`, `moveBack`, `saveAllAxes`, `exitPosition`; plus `status` and `detail` with the same values as `easyExit.status` / `detail`. Who sits in front of `rearBlock` below is per seat (rear-left for the driver, rear-right for the passenger); `rearBlock`, `returnIfMoved` and `shadow` are shared. A backend without `easyExit.passenger` is older: the app greys out the Passenger seat row and its exit position rows |
| `easyExit.rearBlock` | "Disabled with rear passengers", persisted, default on, shared by both seats: each rear belt blocks only the seat in front of it (rear-left the driver's, rear-right the passenger's). A belt heard buckled behind a seat is remembered for that seat until the next switch-on after the car was switched off, so the switch-off (driver) or unbuckling (passenger) moves that seat back nothing (`blocked`) even if the belt is unbuckled by then; a buckle during that seat's exit stops it, and the return's rearward hold and stop follow the belt heard buckled now |
| `easyExit.returnIfMoved` | "Return even if the seat was moved", persisted, default on, shared by both seats. Off: a seat moved while out (its position, read as the return is about to start, is neither where the exit left it nor where the passenger/driver sat), or moved with the driver's seat switch during the return, stays where it was put, and the sitting position is dropped. A fold for rear access never counts as moved |
| `easyExit.shadow` | shadow mode, persisted, default **on**: a missing or non-boolean value, an old or broken settings file all count as on; only exactly `false` lets motors run. In shadow mode easy exit runs its whole logic for both seats on the car's live signals with every motor command cut off between the core and the car helper, using a virtual seat per seat (driver and passenger) and its own shadow state file and log. Not shown in the app. Changing it is refused unless easy exit is already off for both seats (`enabled` false and `passenger.enabled` false) and no move of either seat runs, and never in a `set` with `enabled: true` or `passenger.enabled: true` |

`rollerRemap.status` values:

| Value | Meaning | App shows |
|---|---|---|
| `off` | disabled by the user; helper stopped, the roller does what BMW made it do | checkbox off |
| `master-off` | the master switch is off (the feature's own `enabled` is kept); helper stopped | checkbox greyed, showing the kept setting; status "Automations are off" |
| `starting` | enabled, helper starting or waiting for the AudioManager | checkbox on, status "Starting…" |
| `active` | enabled, helper running and the AudioManager available | checkbox on |
| `no-hook` | enabled, but the HMI hook isn't loaded (not installed, or turned off by the boot guard): the roller is unchanged | checkbox on, status "Needs a head-unit restart" |
| `error` | enabled, helper keeps failing (`detail` says why) | checkbox on, status "Not working" |

`easyExit.status` values (the spec's states; the Disabled state has three reasons: `off`, `master-off`, `comfort`):

| Value | Meaning | App shows (Easy exit page, status line) |
|---|---|---|
| `off` | disabled by the user; its car helper stopped | checkbox off, no status |
| `master-off` | the master switch is off | checkbox greyed, "Automations are off" |
| `comfort` | Comfort's easy exit (the Seats app's) is on, whether ours is switched on or not: ours does nothing, its car helper is stopped, and switching it on is refused. Reported while the master switch is on | ours on: "Disabled: Comfort's easy exit is on"; ours off: "Comfort's easy exit is on" (why switching it on is refused) |
| `starting` | on; the car helper is starting or hasn't confirmed its subscriptions yet | "Starting…" |
| `error` | on; the car helper keeps failing: three failed runs in a row before the car confirmed its subscriptions, or its binary missing (`detail`: the exit code and its last stderr line). Reported by the backend's shell around the core, over any state the core is in (not over `off` or `comfort`); the helper keeps being restarted with backoff, and the status goes back to the core's once the subscriptions are confirmed | "Not working" |
| `ready` | on, waiting: switching the car off while it stands in P moves the seat back | "Ready" |
| `blocked` | on; the last switch-off moved nothing because of `rearBlock` (`detail` `rear passenger`): the rear-left belt was heard buckled now or remembered from during the drive. Until the next switch-on or switch-off | "Blocked: rear passenger" |
| `exiting` | the seat is moving back | "Moving out" |
| `out` | the seat is in its exit position (the sitting position is kept); also after a backend restart or head-unit reboot while out, without moving the seat. `detail` `rear passenger`: the rear-left belt buckled during the exit and stopped it part way (until the return, a switch-on or a switch-off); `returns at the next standstill`: the return went on while driving but a rearward part was left (it runs, without a new return event, when the car stands again with the driver's door shut); `returns when the door shuts`: the driver buckled or switched on (not a remote start) while the driver's door was open; the seat returns when it shuts, if the driver is still buckled or the car still on (forgotten at a switch-off, a sleep, a restart, a seat switch or memory button press, or easy exit switched off); `buckle again`: Out with no other detail, and nothing new will return it (the service restarted, or the unit woke, after the buckle or switch-on): for the driver's seat while the driver is heard buckled (exactly 1), the driver's door shut, the car on and standing (also during a remote start); for the passenger's seat while the passenger is heard buckled, their door shut and the car standing; dropped as soon as one stops holding. Nothing is written or moved; unbuckling and buckling returns the seat (spec D44) | "Out", or "Out, stopped: rear passenger", or "Out, returns when the door shuts", or "Out: unbuckle and buckle to return" |
| `returning` | the seat is moving back to where the driver sat | "Returning" |
| `fault` | three moves in a row failed (`detail`: the last reason, e.g. `session: no answer`); no automatic move until the next switch-on, which clears it (to `out` if a sitting position is kept) | "Fault: " and the reason |

The same values apply to `easyExit.passenger.status` / `detail` for the passenger seat (with the `master-off` of the master switch in both parts). Passenger-specific reasons: `off` / `master-off` / `comfort` as above; `ready` means the passenger seat is waiting for its belt to be heard buckled then unbuckled while occupied and standing; `exiting` after that unbuckling (the car may be on or off); `out` keeps the passenger's sitting position; `returning` on a new buckle with the passenger door shut; `blocked` when the rear-right belt blocks the passenger at the standing check (no exit; an empty or unheard occupancy there drops the wait with no exit and the status stays `ready`); `fault` after three passenger move failures, cleared by a switch-on (or switching the passenger seat off and on). The driver's status line still reports `exiting`/`out` only for the driver's seat.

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
{"cmd":"set","id":5,"feature":"easyExit","enabled":true}
{"cmd":"set","id":6,"feature":"easyExit","exitMode":"fixed"}
{"cmd":"set","id":7,"feature":"easyExit","moveBack":"max","saveAllAxes":true}
{"cmd":"set","id":9,"feature":"easyExit","rearBlock":false}
{"cmd":"set","id":10,"feature":"easyExit","shadow":false}
{"cmd":"set","id":11,"feature":"easyExit","passenger":{"enabled":true,"exitMode":"fixed","saveAllAxes":false}}
{"cmd":"saveExitPosition","id":8,"seat":"driver"}
{"cmd":"saveExitPosition","id":12,"seat":"passenger"}
```

- `id` is optional, echoed in the reply.
- `get` makes the backend send a fresh `state` line (and the reply).
- `set` changes the setting; the new `state` follows. Setting the current value is fine (`ok:true`).
- `set` of a feature while the master switch is off is refused: `ok:false`, `error:"master off"`.
- `set` of `easyExit` with `enabled: true` while Comfort's easy exit is on is refused: `ok:false`,
  `error:"Comfort's easy exit is on"` (the setting stays as it was; other fields in the same line aren't set).
- `master` takes only `enabled`; any other field is refused (`error:"master takes only enabled (not …)"`).
- `acceleration` (only with `rollerRemap`) sets the level; `enabled` may then be left out, or sent in the same line. A level other than the three: `ok:false`, `error:"acceleration must be one of off, low, medium"`. Allowed while the feature is off (kept for its next start).
- `exitMode`, `moveBack`, `saveAllAxes`, `rearBlock`, `returnIfMoved`, `shadow` (only with `easyExit`) set those
  settings for the driver / shared, alone or together, with or without `enabled`; `passenger` is an object with the
  passenger seat's own `enabled`, `exitMode`, `moveBack`, `saveAllAxes` (its `enabled` is off by default, also for
  an older file; `rearBlock`, `returnIfMoved`, `shadow` stay shared). A value other than the listed ones:
  `ok:false`, `error:"exitMode must be one of fixed, automatic"` (`moveBack must be one of little, medium, max`,
  `saveAllAxes must be true or false`, `rearBlock must be true or false`, `returnIfMoved must be true or false`,
  `shadow must be true or false`; passenger fields use `passenger.exitMode must be …`, etc.).
  `exitPosition` and `passenger.exitPosition` are refused (`exitPosition is saved from the seat (saveExitPosition),
  not set` / `passenger.exitPosition is saved from the seat (saveExitPosition), not set`). Allowed while that seat
  is off. Changing `shadow` is refused unless easy exit is already off for both seats (`enabled` false and
  `passenger.enabled` false) and no move of either seat is running:
  `error:"shadow can be changed only while easy exit is off (both seats) and no move is running"`; a `set` that
  changes `shadow` and has `enabled: true` or `passenger.enabled: true` is refused too:
  `error:"shadow can be changed only while easy exit is off, not with enabled true"`. Setting the current value is
  fine. An invalid passenger value never turns the passenger seat on.
- `saveExitPosition` ("Save current position as exit position") takes `seat`: `"driver"` (the default when absent,
  so an older app keeps working) or `"passenger"`. The backend reads that seat and stores fore-aft and height (all
  four axes with that seat's `saveAllAxes`) as that seat's `exitPosition`: `easyExit.exitPosition` for the driver or
  `easyExit.passenger.exitPosition` for the passenger; the reply comes once that is done (about 0.2 s), then the new
  state. Refused while the master switch is off (`master off`), while that seat's easy exit is off (`easy exit is
  off` / `passenger easy exit is off`; the car helper runs only while at least one seat is on), before the car
  helper is ready (`the car helper is not ready`), while either seat moves (`the seat is moving`), for an unknown
  seat (`unknown seat`) or when the seat module doesn't answer (`the seat module did not answer: …`). Saving
  doesn't change `exitMode`. The patch returned when the seat answers is built from the settings as they are at
  that moment, not as they were when the save was asked for: a setting changed while the seat was read (for
  example the passenger seat switched off) is kept, and the answer cannot put old values or the old `enabled`
  back.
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

- **Off:** stops every feature's process (the roller helper; easy exit's car helper once a running seat move has been STOPped), waits until all have stopped, then creates the flag file **`/var/opt/automations/hook-disabled`** (atomically; synced). The loaded hook passes everything on, because the helper is stopped.
- **On:** removes the flag file, starts the features that are enabled. If the hook isn't loaded yet, `rollerRemap` reports `no-hook` until the next head-unit start.
- **Whether the hook loads at boot** depends on how it was installed:
  - **From the Store** (the hook is the preload tool `automations-roller-hook` of `mgu-repo.json`): the Store's own boot guard loads it whenever it is installed and its strikes allow; the flag file plays no part. Removing the hook in the Store takes it out at the next start.
  - **The hand install** (`tools/automations/visit/`, visit 4 only): its guard (`tools/automations/preload/guard.sh boot`) leaves the hook out while the flag file exists.
- A feature switched off leaves the hook loaded (switching it on again needs no restart).

## How the backend carries out `rollerRemap`

- **On:** runs `roller-remap-helper --accel <acceleration> --control-stdin` (`native/automations/`) as a child process, restarts it with backoff if it exits. The helper listens on `/run/roller-remap/roller.sock`; the HMI hook sends roller turns there and steps the volume through it.
- **Acceleration changed while the helper runs:** the backend writes `accel <level>` to the helper's stdin; the helper switches at once (no restart) and logs `acceleration <level>`, which becomes `accelerationApplied`.
- **Off:** stops the helper (SIGTERM). Its socket disappears, and the HMI hook passes roller turns to the HMI again: **no HMI restart is needed either way.**
- **`no-hook`:** the hook is loaded when `/proc/<HmiMain3D pid>/maps` lists `libroller-remap-hook.so`.

## How the backend carries out `easyExit`

- **On:** runs one car helper (`easy-exit-helper` beside `automations.js`, our own SOME/IP transport from
  `native/automations/`; `AUTOMATIONS_EASY_EXIT_HELPER` overrides the path) while the driver's or the passenger's easy
  exit is on (either alone or both), and feeds easy exit's pure core (`tools/automations/lib/easy-exit/core.js`) with
  what it says. Each seat has its own state machine instance (same code, per-seat state: phase, motion, sitting/out,
  returned, learned, failures, fault, blocked, resume, exit targets, rear-belt memory) and per-seat rules for its
  triggers; the decoded car signals, the gateway link, the clock/wake check, the master switch, Comfort and the
  shadow cut-off are shared. When the car is switched off (VehicleCondition from ready or driving to ending or residing) while it stands
  (gear P and the last speed heard under 0.5 km/h), the driver's seat moves to the exit position: **Automatic**
  moves fore-aft only, back by `moveBack` (100 / 200 / 250 counts); **Fixed** moves each saved axis to its saved
  value, except fore-aft never forward (sitting further back than the saved fore-aft leaves fore-aft where it is;
  the other axes still move). Fixed with nothing saved moves nothing (logged). A fore-aft drive that stops making
  progress while standing still has reached the end of its rails: the exit ends there, as done. Too little
  progress without standing still (less than 30 % of the expected progress), or any clear movement back against the
  drive, is the seat switch: STOP, the move ends as `seat switch` (out, never tried again), no further motor job,
  even a brief 200-400 ms tap, or the switch held the way we drove (the seat still moves after three answered
  STOPs); these position checks remain as the fallback for anything the car's own signal does not cover (other
  values, bytes 4-8, the memory SET button) or when it is absent. Each seat's own switch signal itself (`0xb512
  0x8017` driver, `0xb512 0x8015` passenger; not yet tested on a car: any non-zero byte 0-3 or 9 is held, whatever
  the switch, direction, value or memory button; bytes 10-14 ignored) stops that seat's
  running move at once as the seat switch in every phase, with one abort, STOP for the running axes, `switched` in
  the result, no further motor job, no retry, no Fault count and nothing learned; one seat's switch never stops,
  blocks or cancels anything of the other seat. A switch heard held when a move of that seat would start (the exit,
  the passenger's waiting exit, the return, a retry) starts nothing and keeps the state and any sitting position, so
  no motor job goes out for it while it is held. A press while the rearward rest of a return waits (D17) cancels
  that rest like that seat's door opening, also while still driving and as a held level (including first heard
  held): nothing moves while held or after release, Out keeps the sitting position (or drops it to Idle with
  `returnIfMoved` off) until the next return event. A switch press of that seat after a return's motors were
  confirmed stopped, while only the session is being closed, ends as a finished return (Idle, sitting position
  dropped) in both settings, without remembering it in the cross-trip sitting memory; a press before the motors
  are confirmed stopped leaves the return stopped in Out (`returnIfMoved` on) or Idle (off) as above. A drive that stands still at the end stop
  is still done, not a fault. Moves are
  steered by position, at most two motors at once (three stall the backrest), with speed and coast learned per axis
  and direction; every move ends with a STOP on each axis it ran, waits for position reads to confirm each stopped
  axis stands still (STOP again if it still moves; the move ends only once it stands still or with a clear failure),
  and has a deadline for its motors and one for the whole move, every phase included (10 s to the first position
  read; 15 s past the motor deadline to the session's close), so a seat module that answers "response pending"
  (NRC 0x78) again and again still ends it, failed. The diagnostic gateway does NOT queue (car-tested at visit 6:
  a request sent while an earlier one is unanswered is dropped silently), so both seats share one diagnostic queue
  and one request is out at a time, STOPs included; each answer is matched to the request's seat module address
  (`0x6D` driver, `0x6E` passenger), so one seat's late answer is never taken for the other's. A STOP for either
  seat waits for the answer in flight (or 500 ms: reads answer in 120-210 ms, jobs up
  to about 300 ms; 500 ms covers normal answers and is well under 1 s), goes ahead of everything queued for both
  seats (queued motor jobs of its own seat and axis are cancelled), and an unanswered STOP is
  resent every 700 ms (two round trips where the gateway is slow; any other unanswered request too) until answered or a 4 s overall bound (a STOP can legitimately take 2.8 s under load; a late
  answer to the request given up for it is not taken for the STOP's). Both seats' motions share the gateway
  fairly: with both moving, each seat's reads alternate and every running motor job is re-sent well inside the
  module's 3 s self-stop. `motion.js` plans each STOP from its measured round trip, its own STOPs already queued and
  the other seat's traffic; when both seats move it schedules the STOP at the next tick (not only when a read would
  come back in time), and link holds a seat's non-urgent request back for a round trip while the other seat has a
  STOP planned, so one seat's read cannot block the other's STOP. A purposeful stop reaches the module within one
  extra request compared with one seat today and two purposeful stops within one STOP after that: measured in the
  sim, sweep over the move loop with 200 ms gateway round trips, worst case from a stop event (switch-on during both
  exits) to the module acting on STOP is 298 ms for one seat, and with both seats 298 ms for the first STOP and
  498 ms for the second (one 200 ms STOP after the first; bounds in the test 350 / +220 / +230 ms). Two axes' STOPs
  go out one after the other. On a slow gateway (round trips of
  a second) an axis' STOP is planned from its first job, before any read of it returns, assuming it 10 % faster
  than its known speed (short rather than past); two axes are planned to end a round trip apart; a running job is
  resent before another axis starts when the module would otherwise stop it by itself (3.0 s); and a round trip is
  measured without the time a request waited behind STOPs or the other seat. At 1.5 s a move ends short. Auto
  start/stop keeps the condition at driving and never triggers it.
- **Passenger seat (D34-D37, not yet tested on a car; both seats driven at once is unproven there):** the passenger
  seat module is `0x6E`; it answers the same requests with the same four axes, at about the same speeds and coast
  (car-tested with the engine off). Its exit starts **only** when the passenger's belt (`0x3530` byte 3 bits 0-1) is
  heard going buckled -> unbuckled while the seat is occupied (occupancy exactly 3; not heard or any other value
  counts as empty, so nothing moves) and the car stands, whether the car is on or off. Seen unbuckled before the
  car stands, the exit waits; when it stands it checks again (still unbuckled, occupied exactly 3, rear-right not
  blocked) and starts, or drops the wait if empty or blocked. The belt is checked by its level at the moment a move
  would start or stop, and the same rules also cover changes that go through unknown (a bad CRC or 3), which give
  no edge: belt heard as exactly 1 drops a waiting exit (edge or not); unknown keeps the wait waiting; an exit
  starts only with the belt last heard as exactly 0. A running passenger exit stops when the belt is heard as
  exactly 1, and a running passenger return stops when it is heard as exactly 0, as with the edges. Retries do not
  start against the belt's value: an exit retry needs exactly 0, a return retry exactly 1. The passenger seat or
  feature off, the master off, Comfort on, the helper going down, and a wake from sleep still drop the wait and
  reset the new-buckle state. A switch-off never starts the exit. Occupancy is checked only when the exit starts
  (and not on a retry); the passenger getting out during the exit doesn't stop it. Its return is **only** a new buckle
  (unbuckled -> buckled edge) with the passenger's door (`0x5530` byte 3) shut; a restored Out, a switch-on or a
  helper restart with the belt already buckled never starts one, and a switch-on never returns it, but a switch-on
  during the exit stops it. Buckling during the exit stops it; once that stopped exit has ended it returns only if
  the belt is still heard as exactly 1 with that new buckle edge and the door is shut, else it stays Out (door
  open). Unbuckling again before the stopped exit has ended is a new unbuckling: no return, and the exit runs
  again once standing (same conditions as any exit), keeping the first sitting position. Unbuckling during the
  return stops the return and starts the exit again once standing (or waits for standing), keeping the first
  sitting position, with Automatic relative to that sitting position, not where the seat stopped; a new buckle
  before the stopped return ends with the door shut continues the return to the sitting position, with the door
  open it stays Out. Unbuckling during the return's waiting rearward rest (D17, `resume`) cancels that rest and is
  an unbuckling during the return: the exit waits for standing and starts then, first sitting position kept.
  Unknown does not start either move; a stopped return whose unbuckling was followed by unknown keeps the exit
  waiting unless a new buckle came after the unbuckling. The passenger's door opening stops the return; a rearward
  part needs the car standing and the rear-right belt not heard buckled now. Out survives many drives; a later
  unbuckling while simply Out (not a return running or waiting) does nothing and never replaces the sitting
  position. A belt first heard in either state, or going unknown, is no edge. Automatic relative to an existing
  sitting position (when the passenger exits again after an interrupted return) never drives forward
  (`noForward`). The passenger seat has no memory buttons; the driver's seat switch signal (`0xB512 0x8017`) and
  memory 1/2 never stop or block the passenger's seat, and the passenger's byte 9 is only a press that stops the
  passenger seat, never a memory drop. The passenger's own signal (`0xB512 0x8015`, same 15-byte layout as the
  driver's; any non-zero byte 0-3 or 9 is held, bytes 4-8 alone unknown, bytes 10-14 ignored; not yet tested on a
  car) stops the passenger's running move (exit or return) at once as the seat switch in every phase with the same
  result and position fallback as the driver's, refuses to start its waiting exit, return or retry while held,
  cancels its waiting rest of a return like the passenger door opening (Out keeping the sitting position, or Idle
  with `returnIfMoved` off), and never stops, blocks or cancels anything of the driver's seat. The driver's seat
  keeps its switch-off exit and switch-on/buckle return; a switch-on
  clears both seats' faults, and a fault or stop in one seat leaves the other working. The helper runs while either
  seat is on; each seat's saved sitting position and rear-belt memory are its own; a passenger part that is invalid
  in an older state file restores nothing. Auto start/stop keeps the condition at driving and never triggers either
  exit.
- **Rear passenger block** (`rearBlock`, on by default, shared; D36): each rear belt blocks only the seat in front of
  it: the rear-left belt (behind the driver; `0x3530` byte 4 bits 0-1) the driver's, the rear-right belt (behind the
  passenger; byte 5 bits 0-1) the passenger's. A rear belt heard buckled (1) behind a seat when its exit would start,
  or remembered from during the drive (spec D32), skips that seat's whole exit: nothing moves, height neither
  (`blocked`). Only 1 counts: a rear belt not heard since the start or a wake, a belts message with a bad CRC, or any
  other value (0 unbuckled, 2 no seat fitted) is no rear passenger and does not set the memory (spec D30). Each
  seat's memory is set by any belts message heard as 1 for its rear belt, whatever the car's condition (so a belt
  after the switch-off, before any exit, or during a remote start is remembered too: the safe reading, it can only
  keep the seat still), and is persisted per seat with the saved state: `"rearBelt": true` for the driver at the top
  level, `"passenger": { "rearBelt": true }` for the passenger, so a sleep or a service restart doesn't lose it. It
  clears only at a switch-on after the car was off, per seat or both: not at a switch-off, a fold, a
  settings/master/Comfort change, a sleep, or a restart while the car is on (a restart's first condition is no
  edge). Auto start/stop keeps the condition driving and a remote start keeps it standby, so neither clears it; a
  switch-on clears it even while the remote-start signal still reads active for a moment (visit 4). With
  `rearBlock` off the exit runs (the memory is still kept but not used). The rear belt behind a seat buckling
  during that seat's exit stops it at once (STOP); the sitting position is kept, so the return works as after any
  exit (`out`, detail `rear passenger`). The memory blocks only the exit: a return never drives fore-aft rearward
  while that seat's rear belt is heard buckled now (D31): a buckle during a rearward return drive STOPs it at once
  (an `urgent` STOP, sent after the answer in flight), the forward and other axes go on, and the rearward rest is
  held like a return while driving (below): it runs without a new return event once the rear belt is heard
  unbuckled, the car stands and that seat's door is shut. A rear passenger who isn't belted can't be seen: the car
  has no rear occupancy sensor. A front seat fold is not subscribed yet: the captures don't show `0xB51B` `0x801c`
  arriving after a switch-off, so stopping the exit on a fold (D33) waits for a car visit.
- **Standing:** the last speed heard under 0.5 km/h and, on an automatic, gear P heard within the last 2 s (the car
  repeats the gear every ~0.5 s; creeping in D never counts). The backend takes the car for an automatic once it
  has seen gear P, and remembers that on disk. A car that has never reported P (a manual, or one that reports gears
  but never P) stands when the last speed heard is under 0.5 km/h; the parking brake is not used. A reading not heard means not
  standing; engine speed is never used (it reads 0 while rolling with the engine stopped). After the head unit
  sleeps, every reading is stale until it is heard again: the backend sees a sleep as the wall clock jumping
  against its monotonic clock, which pauses while the unit sleeps.
- **The return:** once the seat is out, it returns (every axis the exit moved) to where the driver sat when, with the driver's door shut, the
  driver's belt goes from unbuckled to buckled, or the car is switched on (into ready to drive or driving) while no
  remote start is heard active. A switch-on before the remote-start status has been heard (at the start, or
  again after a wake) counts as during a remote start: no return (D28). Only events after the exit finished
  count: staying buckled from before the switch-off returns nothing. A remote start (the car's "remote start active" signal; the condition stays standby) never
  returns the seat, and a switch-on heard while it is still active doesn't either (on the car the driver's
  brake+start arrived ~0.6 s before the signal cleared: buckling returns the seat then). A belt or door message
  not heard yet, or a belts message with a bad CRC, counts as not buckled / not shut.
- **Interruptions:** the exit stops at once (STOP) and leaves the feature `out` with the sitting position kept when
  the car is switched on, stops standing (out of P, a speed, a gear P gone stale) or the seat switch is used. The
  return stops (`out`) when that seat's door opens, until the next return event. Each seat's switch is read from the
  car's own signals `0xb512 0x8017` (driver, `StatusSeatAdjustmentDR`) and `0xb512 0x8015` (passenger,
  `statusSeatAdjustmentPS`), 15 bytes with the same layout (car-tested at visit 8): byte 0 fore-aft (`01` forward,
  `02` rearward), byte 1 height (`01` up, `02` down), byte 2 backrest (`01` forward, `02` back), byte 3 tilt (`01`
  up, `02` down), byte 9 memory (`01` memory 1, `02` memory 2; driver only). Any non-zero byte 0-3 or 9 is held
  (any value); bytes 4-8 all `00` with those zero is released; a non-zero byte 4-8 alone is unknown; bytes 10-14
  (always `01`) and a short payload are ignored; not yet tested on a car. The core uses each seat's own signal for
  that seat only (one seat's switch never stops, blocks or cancels anything of the other seat); the passenger's
  byte 9 is only a press that stops the passenger seat. As the fallback for anything the signal does not cover (other values,
  bytes 4-8, the memory SET button) or when the signal is absent, seat motion the backend didn't command is used (in
  its position reads during a move: an axis it doesn't drive leaving its place, a driven axis going back 4 counts
  or more, or too little progress for the time the motor has run without standing still at the end of its rails).
  Either stops that seat's move as the seat switch (STOP, no further motor job, whatever the driver does next; the
  result is `switched`, nothing is learned and a failed move is not retried or counted towards Fault; the other
  seat's move goes on), also when the
  switch is held in or against our drive direction or the seat is standing still, and during the return leaves the
  feature `out` (`returnIfMoved` on) or drops the sitting position (off); after the motors were confirmed stopped
  (only closing the session left) it ends as a finished return (Idle, sitting position dropped) in both settings,
  without remembering it for drift. A switch heard held when a move of that seat would start starts nothing: the
  exit stays `ready`, a passenger waiting exit is dropped, the return stays `out` with the sitting position kept,
  and a failed move of that seat is not retried; the next proper switch-off or return event works once the switch
  is released. A press of that seat's switch while the rearward rest of a return waits (D17) cancels that rest
  like that seat's door opening, also while still driving and as a held level (also first heard held): `resume` is
  cleared, nothing moves while held or after release, and the next return event is needed; Out keeps the sitting
  position (`returnIfMoved` on) or drops it to Idle (off). After a head-unit sleep or a helper restart the held
  state is unknown again. The return goes on while the car
  pulls away, but a rearward fore-aft drive needs the car standing and, with `rearBlock` on, the rear-left belt
  not heard buckled, checked before every motor job: otherwise that drive is held (STOP if it runs) and runs, without
  a new return event, the next time both hold with the driver's door shut (`out`, detail `returns at the next
  standstill`). With `returnIfMoved` off, the position is read as the return is about to start: an axis that is
  neither where the exit left it nor where the driver sat (10 counts) means the seat was moved, and it stays; a fold
  for rear access returns the seat exactly, or (seen after an exit) to the fore-aft position from before it, so it
  never cancels the return. When a return finishes, the core remembers in memory (not persisted) both the true
  sitting position it was returning to and the final position read where the seat stopped; at the next exit's first
  read, per axis, a position within 2 counts of that final read is read noise and keeps the remembered sitting
  position (however far the return missed its target), while a larger change is the driver moving the seat and the
  new position counts. Memory 1 or 2 heard held (`0xb512 0x8017` byte 9 = `01` or `02`, `seatMemDR` = 1 or 2, also
  first heard held) drops that memory so
  the next exit takes the seat's real position; during an exit whose sitting position has not been read yet the drop
  waits until that exit ends, so the exit's own sitting position still uses it, and a press during a return never
  leaves it set (not yet tested on a car). The passenger's byte 9 only stops the passenger seat and never drops this
  memory. A return that failed, was stopped or found the seat moved does not set it.
- **Driver profile change (D38; not yet tested on a car):** the driver's exit saves the active profile number
  (`0x100b 0x8004`) heard when it starts, with the sitting position and in the saved state (`profile`). A known
  number (0-6 or 10) heard later that differs from it cancels the return, whatever "Return even if the seat was
  moved" says: while Out (also Disabled or Fault) the sitting position is dropped at once; a running exit or return
  is stopped and the sitting position dropped when it has ended, with no try again. The car has moved the seat to
  the new profile's position by then, and changing back does not bring the return back. 14, 15, any other value,
  no number heard yet (also after a wake or a helper restart, until it is heard again), an exit that heard no
  number, and an older saved state without `profile` change nothing. Any change of the last known number heard
  also drops the remembered sitting position from the last return. The passenger seat is not affected.
- **Faults:** per seat. A move that fails (no answer, a refusal, a stalled motor other than fore-aft, a deadline) is
  tried again at once, the exit to the same place, where it could start now: the driver's exit while the car stands,
  isn't switched on, no rear-left belt blocks it and no driver seat switch is held; the passenger's exit while the
  car stands, no rear-right belt blocks it and no passenger seat switch is held (the car being on is fine for the
  passenger exit, and occupancy is not rechecked on a retry); the driver's return with the driver's door shut and
  no driver seat switch held; the passenger's return with the passenger door shut and no passenger seat switch
  held. A stop heard while a failed move is still ending (a switch-on, a rear buckle,
  the door opening, a buckle/unbuckle, or a seat switch press of that seat, its STOPs and the session's close unanswered)
  wins: no try again, no Fault count for the seat switch; three failures in a row put that seat into `fault`
  (`detail` the last reason): no automatic move of it until the next switch-on, which clears both seats' faults (to
  `out` if a sitting position is kept; the return waits for the next return event). A move that finishes starts the
  count over. Switching a seat off and on clears its fault too. A fault in one seat leaves the other working.
- **Shadow mode:** `easyExit.shadow` is on by default until the parked motion test has passed on the car, and covers
  both seats. Easy exit's core still runs unchanged on the car's live signals, but every line from the core goes
  through one allowlist (`lib/easy-exit/shadow.js`) before the helper: only `sub` lines and gateway calls to a
  seat's module (`0x6D` driver or `0x6E` passenger) that is on, or was switched off while a move of that seat is
  still ending (its confirming reads and session close), that decode exactly to the position read (`22 d7 02`) or
  either session (`10 03`, `10 01`) reach the helper; a call to a seat that is off with no move of its running is
  blocked, and a passenger seat that was never on sends nothing to `0x6E`. Motor jobs and STOPs
  of either seat never do: a pure virtual seat per seat answers them in that seat's real wire format (`ok <id>
  00000001`, then the gateway event about 200 ms later) and moves a per-axis offset from that real seat at the
  per-direction speeds of `motion.js`/`sim-car.js`, with coast and the module's own 3 s stop after the last job. No
  motor byte ever reaches the real car in shadow mode for either address. Position answers from the real helper get
  that seat's offset added before the core sees them, so real seat movement (the seat switch, a memory recall)
  still shows through; every other helper line passes through unchanged. Anything else from the core (malformed
  lines, another unit, an unknown request, `urgent` except a STOP) never reaches the helper, is logged loudly and,
  when it has an id, answered with `error <id> …`. While the helper is down, motor jobs and STOPs are dropped and
  logged like in live mode (`helper.send` would fail), with no synthesised answer and no virtual movement; a helper
  restart mid-move is handled by the core exactly as in live mode (no shadow-only recovery). `saveExitPosition`
  saves that seat's real position (that seat's virtual offset removed). The core's saved state and both virtual
  offsets live together in `/var/opt/automations/easy-exit-shadow.json` (`AUTOMATIONS_EASY_EXIT_SHADOW_STATE`;
  default beside `easy-exit.json`), restored at start; a file from before the passenger seat has a flat driver
  offset and loads as the driver's with the passenger off. The real `easy-exit.json` is never read, written or
  deleted in shadow mode. Changing `shadow` re-initialises the core from the right file, so a virtual `out` can
  never cause a real return move; going back to real mode deletes the shadow state file. When a seat's persisted
  state no longer has a sitting position (its return finished or it was dropped), that seat's virtual offset is
  reset to 0 on every axis before saving, once no move of either seat runs, so its next exit starts from the real
  seat. The virtual seats know no end stops or obstructions. To turn shadow mode off, with both seats' easy exit off
  and no move running, `set` `easyExit.shadow` to `false` (never with `enabled: true` or `passenger.enabled: true`
  in the same `set`), then switch easy exit on.
- **Decision log (both modes):** `/var/opt/automations/easy-exit.log` (`AUTOMATIONS_EASY_EXIT_LOG`, default beside
  `easy-exit.json`) is appended, one ISO wall-clock line per entry, bounded at 256 KB by rotating to one `.1` file.
  Shadow and live modes write the same entries: `service start` with `mode shadow` or `mode live` and the service
  version when available; a change of mode (`mode live`, `mode shadow`); every core log line; every status change;
  changes of the deciding car signals (condition, gear, speed across the 0.5 km/h standing threshold, the driver's,
  passenger's, rear-left and rear-right belts, the passenger occupancy, both doors, remote start, parking brake, the
  driver's and passenger's seat switches: `signal seat switch held: <switchText>` / `signal seat switch released` /
  `signal seat switch unknown: <switchText>`, one entry per seat only when its decoded state or text changes, the
  passenger's prefixed `passenger: `; never periodic repeats); each motor job
  sequence (axis, direction, start, STOP, positions; repeated sends summarised) with `would send` in shadow mode,
  `sent` in live mode, or `not sent: helper down` when dropped; and the real position at the start and end of each
  move. The driver's existing lines are unchanged (`motor job SLV …`, `move exit …`, `status out`); every passenger
  seat entry has the prefix `passenger: ` (`passenger: motor job SLV …`, `passenger: move exit …`, `passenger:
  status out`) and the signal lines name the seat (`signal belt passenger …`, `signal belt rear-right …`, `signal
  door passenger …`, `signal passenger occupancy …`). Positions in live mode are the real ones only; shadow mode
  adds the virtual position. Entries are buffered while a move of either seat runs and nothing is written to disk
  until both have ended. Lines that cannot be written (the car remounts its
  disk read-only just before it sleeps and writable again 0.6-0.9 s after it wakes) are kept in memory, bounded at
  200 lines: the oldest are dropped and a note in the file says how many, and the kept lines are written in order
  with their original time stamps before the next line that can be written. No timer retries them—the next write is
  enough—and the warning is logged once per failure period. In live mode each line goes to the helper before
  anything is logged, and every logging call is wrapped: a failed or throwing logger cannot stop or delay a STOP,
  block the feature or throw into it.
- **Saved state:** where each seat's occupant sat and where that seat ended are saved in
  `/var/opt/automations/easy-exit.json` (atomically: temp file, fsync, rename) when a seat's exit finishes (or stops
  part way), saved again when a stopped return leaves the seat elsewhere, and dropped when that seat's return
  finishes or its sitting position is dropped: a few writes per drive, only on changes, never periodic, never during
  a move of either seat. Today's keys stay the driver's (`sitting`, `out`, `rearBelt`); the passenger's are nested:
  `"passenger": { "sitting", "out", "rearBelt" }` (only the keys that have values). The file also keeps
  `"automatic": true`, written once, when gear P is first seen (shared), and `"rearBelt": true` /
  `"passenger": { "rearBelt": true }` while each rear belt is remembered (D32, D36), written when set and removed
  when cleared at the switch-on; an older file without them reads as not remembered. A file from before the
  passenger seat (version 3, no `passenger` part) loads as the driver's with the passenger off; only a complete,
  valid passenger part (sitting and out together, or neither) restores, and an invalid one is ignored rather than
  moving the seat. A write asked for during a move of either seat (a stopped return's new out position as a failed
  return is tried again, gear P first seen, a belt memory set or cleared, or the other seat's exit) waits until
  neither seat moves; on a manual car with nothing to keep it is deleted when the last position/memory clears. At
  start the backend reads it: each seat with a sitting/out pair comes back as `out` and waits for its own new
  return event, and the belt and automatic memories are restored; restoring never moves a seat. A file that makes no
  sense is ignored. In shadow mode the core's saved state and both seats' virtual offsets are saved together in
  `easy-exit-shadow.json` instead (above); a seat's virtual offset is reset to 0 before saving when its saved state
  has no sitting position.
- **Off:** stops a running move (STOP), then the helper.
- **Disabled by the master switch or Comfort's easy exit:** one switch for both seats; a running move of either
  seat stops at once (STOP), its sitting position is kept, and the helper stops once both seats' STOPs are answered
  and confirmed (5 s at most). Back on (the master switch on, Comfort's easy exit off), each enabled seat is `ready`,
  or `out` with its kept sitting position, and the next return event returns it. A flip back before the STOP is
  answered waits for it, so the sitting position is never lost.
- **Comfort's easy exit:** while the master switch is on, the backend reads `settings.easyExit` in Comfort's
  `/var/opt/iteriodev-comfort/data.json` at start and every 2 s; when the master switch goes off the poll stops, and
  when it comes back on the backend reads the file afresh and always feeds the value to the core (also after a
  re-initialisation). Like Comfort, it counts it as on unless it is
  exactly `false` (a missing or unreadable file, or one that isn't JSON, is on); with no `/var/opt/iteriodev-comfort`
  folder Comfort isn't installed, and it is off. Comfort may stay installed; only its easy exit has to be off
  (Seats app). Details: `tools/automations/README.md`, "Comfort's easy exit".
- Settings: `easyExit: { "enabled": bool, "exitMode", "moveBack", "saveAllAxes", "exitPosition", "passenger": { "enabled": bool, "exitMode", "moveBack", "saveAllAxes", "exitPosition" }, "rearBlock", "returnIfMoved", "shadow" }` in
  `settings.json`, settings version 3 (a missing or unknown value reads as its default; `shadow` defaults to on unless
  exactly `false`; `passenger.enabled` defaults to off and is off in a file from the current version without the
  passenger part; an invalid passenger part or value falls back safely to the whole passenger part off with the
  other passenger fields at their defaults; `rearBlock`, `returnIfMoved` and `shadow` stay shared).

## Easy exit: the helper's line protocol

Between the backend and its car helper: the helper's **stdin** takes requests, its **stdout** carries answers and
events, one per line; its stderr is for log lines only. IDs are hex with `0x`; payloads hex without, `-` for empty.
Every request has a decimal id, repeated in its answer; answers may come in any order, events at any time between.

| Backend → helper | Answer |
|---|---|
| `sub <id> <svc> <inst> <major> <eventgroup> <event>...` | `ok <id>` once subscribed (current values then follow as events), or `error <id> <text>` |
| `call <id> <svc> <inst> <method> <major> <hex\|-> [urgent]` | `ok <id> <reply hex\|->` or `error <id> <text>` (`error <id> service 0xb513.1 not there`, `no reply`) |

| Helper → backend (unasked) | |
|---|---|
| `ev <svc> <event> <hex>` | an event, e.g. `ev 0x1531 0x8002 0a001112020a02` (`-` for an empty payload) |
| `up <svc> <inst>` / `down <svc> <inst>` | a service the helper uses (subscribed or called) came / went, e.g. `down 0xf8a6 128`. Only a service that was there is reported gone. The core ignores both today |

- **`urgent`:** the helper still sends this call before every request it still holds, and the word stays in the
  protocol (the native helper and shadow mode know it). The core no longer sends a STOP beside a diagnostic call
  in flight: link.js waits for that call's answer (or 500 ms) and sends the STOP (`urgent`) one at a time, so the
  gateway does not drop it; the helper's urgent rule then puts it ahead of anything else the helper holds.
- **What the helper holds:** one call per method (service, instance, method) is out at a time; the next waits for
  its answer, in arrival order (the gateway carries one request at a time). A call to a service not seen yet waits
  for it up to 2 s. An urgent call waits for neither: if one arrives it goes out at once, beside the one out. The
  core keeps at most one diagnostic gateway call out, so a STOP sent as urgent waits in the core for the answer in
  flight (or its short bound) first.
- **Errors from the native helper** (`easy-exit-helper`): `no reply` (no answer within 3 s; the next held call then
  goes), `service 0xf8a6.128 not there` (not seen within 2 s, or gone: at once), `service 0xf8a6.128 lost` (it went
  while the call was out), `return code 0x01` (the service answered with an error), `bad call: …`, `bad sub: …`,
  `unknown request: …`, `subscription refused (0x07)`. A line without a decimal id is logged and dropped.
- **Subscriptions** are answered `ok` once the subscription is acknowledged or its first value comes, whichever is
  first; a service not there yet keeps the `sub` waiting (no timeout). When a service goes and comes back, the helper
  subscribes again by itself and the fields' current values come as events; no new `sub` is needed.
- **The helper stops** on EOF on stdin (the backend gone), SIGTERM or SIGINT, exit code 0.
- **The seat module** is reached through the diagnostic gateway: `call <id> 0xf8a6 128 1 1 <request>` (the `ok`
  only says the request went out), the module's answer comes as `ev 0xf8a6 0x8001 <answer>`. The core keeps one
  diagnostic request in flight (a STOP goes out after the answer in flight or a 500 ms bound, and is resent every
  700 ms until answered or a 4 s overall bound) and matches answers by unit, service and echoed bytes. The gateway
  does not queue: a request sent while an earlier one is unanswered is dropped silently. Frames:
  `tools/automations/lib/easy-exit/protocol.js`, and the workspace's `car-docs/seat-module.md`.
- **What the core subscribes to:** `0x1531 1 1 2 0x8002` (VehicleCondition), `0x1536 1 1 4 0x8004` (gear),
  `0xb519 1 1 1 0x8008 0x803e` (speed, parking brake), `0x3530 1 1 1 0x8001` (belts: the driver's in byte 2,
  bits 0-1; CRC in byte 0), `0x5530 1 1 1 0x8001` (doors: the driver's in byte 2, 1 open, 0 shut),
  `0xb538 1 1 1 0x8016` (park functions: byte 5 = 2 while a remote start is active),
  `0xb512 1 1 1 0x8017 0x8015` (**optional**; both seat switch signals, 15 bytes with the same layout: byte 0
  fore-aft, byte 1 height, byte 2 backrest, byte 3 tilt (`01`/`02` each), byte 9 memory button (`01` memory 1,
  `02` memory 2; driver only, `0x8015` has none); any non-zero byte 0-3 or 9 is held, bytes 4-8 all `00` with
  those zero is released, a non-zero byte 4-8 alone is unknown, bytes 10-14 ignored, short payloads ignored;
  refused or never answered, easy exit still becomes ready and works with the position fallback, logging a
  refusal; not yet tested on a car),
  `0x100b 1 1 4 0x8004` (**optional**; the active driver profile number, byte 0: 0-6 users, 10 guest, 14 default,
  15 none; the first value comes on subscribe; refused or never answered, easy exit still becomes ready and a
  profile change is not seen),
  `0xf8a6 128 1 1 0x8001` (the gateway's answers).
- Close to `hmictl serve`'s lines (the workspace bench speaks those), plus request ids and `urgent`.
- The process ending counts as every request failing; the backend restarts it with backoff and subscribes again.
