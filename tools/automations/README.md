<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Automations backend

The root service behind the Automations app (`apps/automations/`). It serves the control socket of
[`docs/automations-protocol.md`](../../docs/automations-protocol.md) and carries out the **master switch** and its features:
`rollerRemap`: while on, it runs `roller-remap-helper` (`native/automations/`) as a child process, with the user's
volume acceleration level (`rollerRemap.acceleration`: off, low, medium (default)); and `easyExit` (what is
car-tested: "Status" below; the workspace's `.scratch/easy-exit/`): switching the car off while it stands (gear P heard within 2 s and the last
speed under 0.5 km/h; on a car never seen in P, the speed alone; stale readings after a head-unit sleep never count) moves
the driver's seat back (to the exit position: Automatic, fore-aft back by A little / Medium / Max, or Fixed, a
position saved from the seat), unless someone is belted in behind the driver ("Disabled with rear passengers", on
by default; a rear-left belt heard buckled is remembered until the next switch-on after the car was off and blocks
the exit even after unbuckling, a rear-left buckle during the exit stops the seat, and the return's rearward hold
follows the belt heard buckled now; a rear-left belt not heard is no rear passenger); the
driver's new buckle or switch-on, with the door shut, returns it (never a remote start; with the door open, it
returns when the door shuts), and the out state survives
a restart. Both seats' own seat switch signals (`0xB512 0x8017` driver and `0xB512 0x8015` passenger: every switch,
direction and the driver's memory buttons decoded; 0.3.1, **not yet tested on a car**) and
the position-based fallback stop that seat's running move as the seat switch (one seat's switch never touches the
other); a switch heard held when a move of that seat would start starts nothing. A switch-on or losing standing
stop the exit, the door opening stops the return, a rearward drive waits for the car to stand, and three failed moves in a row put it into Fault until the
next switch-on. Easy exit is Disabled, and says why, while it is switched off, the master switch is off or
**Comfort's easy exit is on** (below); either of the last two stops a running move at once and keeps the sitting
position.

**Passenger seat** (`easyExit.passenger`, off by default; spec D34-D37; **not yet tested on a car**, and both
seats moving at once is unproven there): the same core runs a second state machine for the passenger seat
(`0x6E`) with its own saved sitting/out position, rear-belt memory, learned speeds/coast, failures/fault, blocked,
waiting exit and door/buckle state, sharing the decoded car signals, the helper and one serialized gateway link.
Its exit starts only when the passenger belt is heard going buckled -> unbuckled while the car stands and the
passenger seat is occupied (occupancy exactly 3), car on or off (a switch-off never starts it); seen unbuckled
before standing it waits and starts once standing (checking still unbuckled, occupied 3, rear-right not blocked;
a new buckle, disabling, master off, Comfort on, helper loss or wake drops the wait); occupancy is not rechecked on
a retry or during the exit. The belt is also checked by its level at the moment a move would start or stop
(review fix-17): belt heard exactly 1 drops a waiting exit even without an edge, unknown keeps waiting, and an
exit starts only with belt heard exactly 0; a running exit stops on exact 1 and a running return stops on exact 0,
also through unknown (no edge); retries need exact 0 (exit) or exact 1 (return). Its return is only a new buckle
with the passenger door shut (a restored Out, switch-on or helper restart with the belt already buckled does not
return; a switch-on never returns it but stops an exit); buckling during the exit stops it, and the return once
that exit ends goes on only if the belt is still heard 1 with that new buckle edge and the door shut, else stays
Out; unbuckling again before a stopped exit ends is a new exit once standing (first sitting position kept);
unbuckling during the return stops it and exits again once standing, while a new buckle before the stop ends with
the door shut continues the return (door open stays Out); unbuckling during the D17 waiting rest cancels that rest
and is an unbuckling during the return (the exit waits for standing); unknown keeps a stopped return's exit
waiting unless a new buckle came after the unbuckling. An Automatic exit relative to an existing sitting position
never drives forward (`noForward`). The passenger's door opening stops the return; a rearward drive needs standing
and no rear-right buckle. Out survives drives; a later unbuckle while simply Out does nothing. The passenger seat
has no memory buttons; its own switch signal (`0xB512 0x8015`) stops the passenger seat as the seat switch,
starts no passenger move while held (the exit, the return or a retry), cancels its waiting return rest and
refuses a waiting exit while held, while the driver's signal and memory 1/2 never act on the passenger seat. (The
passenger's byte 9 is only a press that stops the passenger seat, never a memory drop.)
`rearBlock` is shared but each rear belt blocks only the seat in front of it (rear-left the driver, rear-right the
passenger); `returnIfMoved` and `shadow` are shared. A switch-on clears both seats' faults; one seat's fault or
stop leaves the other working. The helper runs while either seat is on. Saved files keep the driver's keys as
before and nest the passenger's under `passenger` (including `rearBelt`); an older version-3 file loads with the
passenger off and an invalid passenger part restores nothing. Both seats share one gateway queue: one request out
at a time, answers matched to the module address, a STOP for either seat ahead of everything queued for both, and
each seat's STOP planned against the other's traffic (a seat's non-urgent request is held for a round trip while
the other has a STOP planned); a request of a dropped tag stays in the queue as an orphan until answered or timed
out, so the next request is not sent beside it. No request ever goes to `0x6E` while the passenger seat is off;
with the passenger off the driver's seat's helper lines, persisted state and statuses are identical to the code
before the passenger seat (the only accepted difference is the remembered rear-right belt being logged and saved).

**Shadow mode is on by default** (`easyExit.shadow`: true unless exactly `false`): easy exit's core runs on the
car's live signals for both seats, but every motor command is cut off at one allowlist between the core and the car
helper, and a virtual seat per seat (driver and passenger) with per-axis offsets from the real seats plus a
decision log (written in both modes, `easy-exit.log`) show what it would have done. Only gateway calls to a seat
that is on pass; a seat switched off while a move of its still runs keeps passing its confirming reads and session
close until that move has ended, then is blocked, and a seat that was never on blocks everything (nothing reaches
0x6E); no motor byte reaches the real car for either address. To turn it off, with both seats' easy exit already off (`enabled: false`, `passenger.enabled:
false`) and no move of either seat running, `set` `easyExit.shadow` to `false` (not in the same `set` as
`enabled: true` or `passenger.enabled: true`); only exactly `false` lets motors run. The virtual seats know no end
stops or obstructions: it is a test aid, not a safety model.

**Since 0.1.2** (2026-12-14) the levels are off / low / medium: medium is the curve picked on the car at visit 5
(then called low), low is a new, gentler one, and high is gone. `rollerRemap` is off on a fresh install again (0.1.1
had it on while the app couldn't open its page); settings version 2 carries an older file over (below).
**0.2.0** adds easy exit (off until switched on; settings version 3) and its car helper, `easy-exit-helper`; app 0.2.0
needs it.
**0.2.1** fixes what easy exit's first real moves on a car showed: a stop on purpose now stops the seat right away
(it was sent beside an unanswered request, which the car's gateway drops), a brief tap of the seat switch ends the
move, the sitting position no longer drifts from trip to trip, and log lines from around a sleep are no longer lost.
Its stops passed on the car at visit 7 (2026-12-15).
**0.2.2** makes "Disabled with rear passengers" remember a rear-left belt heard buckled until the next switch-on after
the car was off, so a passenger who unbuckles before the switch-off still blocks the exit. Not yet tested on a car.
**0.3.0** (not yet tested on a car): easy exit recognizes the driver's seat switch from the
car's own `0xB512 0x8017` signal (the fore-aft switch and memory button 1 held), stopping any running move at once
and starting none while it is held; the position-based detection stays as the fallback for the switches, directions
and memory buttons never captured. A memory 1 press also drops the remembered sitting position from the last return,
so the next exit takes where the seat really is. It also adds the passenger seat
(`easyExit.passenger`, off by default): its own exit on passenger unbuckling, return on a new buckle with the
passenger door shut, per-seat saved state and rear-belt block, shared gateway link and shadow mode, app row and
exit-position settings. App 0.3.0 needs it.
**0.3.1** (not yet tested on a car; app 0.3.0 works with it unchanged): the seat switch signals
`0xB512 0x8017` (driver) and `0xB512 0x8015` (passenger) are decoded completely (same 15-byte layout: bytes 0-3
fore-aft/height/backrest/tilt, byte 9 memory button `01`/`02` driver only; any non-zero byte 0-3 or 9 is held,
bytes 4-8 alone unknown, bytes 10-14 ignored), with `seatHeld(car, seat)`, `memoryPressed(car)` and
`switchText(bytes)`, decision-log lines naming what is held for both seats, and edges per seat. The core now acts
per seat: each seat's own switch stops that seat's running move and cancels its waiting return rest, one seat's
switch never stops, blocks or cancels the other seat, and a switch heard held starts no move of that seat (the exit,
the passenger's waiting exit, the return and a retry). The driver's memory button 2 now drops the remembered
sitting position like memory 1 (`memory N pressed: ...`); the passenger's byte 9 is only a press that stops the
passenger seat, never a memory drop.
**0.3.2** (ticket 20; not yet tested on a car; app 0.3.1 shows its new hint, app 0.3.0 works with it): the
driver's seat no longer stays Out when its return event was missed. A switch-on after a head-unit sleep is no
longer taken for a remote start: the remote-start value is kept across the wake (the car sends it only on
subscribe and on change), and only a heard "active" counts as remote (D39). A buckle or switch-on with the
driver's door open is remembered (status `out`, detail `returns when the door shuts`), and the seat returns when the door shuts, if the driver is still buckled or the car on and
no remote start is active; a switch-off, a sleep, a helper restart, a seat switch or memory button press, easy exit
Disabled or leaving Out forget it, and a door stop during a return does not set it (D40). The driver's belt heard
0, then only unknown values (3, a bad CRC, or nothing), then 1 within 30 s of the last 0 is a buckle (D41; visit
8's R, where the belts went silent and came back all 3 after a wake). A wall clock jump of at most 60 s within 5 s
of a wake is the clock being corrected, not another sleep, so the readings heard since the wake are kept (D42). A
restart or wake after the driver already buckled and switched on still moves nothing (D43).
**0.3.3** (ticket 18; not yet tested on a car; works with app 0.3.0 and 0.3.1): a driver-profile change cancels
the driver's return (D38). The exit saves the profile number heard at switch-off (`0x100b 0x8004`, persisted as
`profile`); a known number (0-6, 10) heard later that differs drops the sitting position while Out, Disabled or
Fault, and stops a running exit or return with no try again, whatever "Return even if the seat was moved" says.
Changing back keeps the return cancelled. 14, 15, other values, no number heard and an older saved state without
`profile` change nothing; the passenger seat is not affected. The subscription is optional.
**0.3.4** (ticket 22; not yet tested on a car; app 0.3.2 shows its hint, apps 0.3.0 and 0.3.1 show "Out"): when
nothing new will return the seat, Out gets the detail `buckle again` (D44), which app 0.3.2 shows as "Out: unbuckle
and buckle to return". It is published while that seat's belt is heard exactly 1, its door shut and the car
standing (P within 2 s, under 0.5 km/h); for the driver also with the car on (a remote start doesn't hide it). It
is only published: nothing is written and nothing moves. When gear P goes stale, a tick drops the hint.

Plain Node, no dependencies; written for the head unit's **Node 8.16.2**.

- `automations.js`: entry point, config from the environment (see its header), wires the parts below, SIGTERM.
  Nothing feature-specific beyond the list of feature modules it builds.
- `lib/backend.js`: the settings, the master switch and the features, behind the protocol's `get` and `set`. Each
  feature is a **module** with one interface (the file's header): `name`; `loadSettings(raw, fileVersion)` reads its
  own section of `settings.json`; `parseSet(msg)` checks its own `set` fields and returns a patch or an error;
  `state(section)` is its part of the state; `apply(section, prev)` brings what it runs in line with its settings
  (only while the master switch is on); `stop(cb)`; it emits `change`. The backend does the rest the same way for
  every feature: unknown features and `set`s while the master is off are refused, `enabled` is checked, a change is
  saved and then applied, master off stops every feature and writes the flag once all have stopped, master on
  removes it and applies every feature, and status reads `master-off` while the master is off.
- `lib/roller-remap.js`: the `rollerRemap` feature module: its settings (levels, version-1 carry-over below), the
  helper (`lib/helper.js`) and its status.
- `lib/easy-exit.js`: the `easyExit` feature module, the **shell** around easy exit's pure core: it runs the car
  helper (`lib/helper.js` with its stdout piped; `AUTOMATIONS_EASY_EXIT_HELPER`, default `easy-exit-helper` beside
  `automations.js`: our own SOME/IP transport, `../../native/automations/src/easy_exit_helper.cpp`), feeds the core every
  helper line, the helper's start and end, the settings and ticks (each with `Date.now()` and a monotonic time from
  `process.hrtime`), and carries out what the core says: lines to the helper, the state to save
  (`AUTOMATIONS_EASY_EXIT_STATE`, default `/var/opt/automations/easy-exit.json`: whether the car is an automatic,
  and where each seat's occupant sat while out, the driver's keys at the top level and the passenger's nested under
  `passenger`; written atomically, deleted when the core says null; read back at start and handed to the core, which
  restores each Out without moving), the status of each seat,
  log lines, the next tick. The status it reports is the core's per seat, except `comfort` and `off` (its own
  reading of Comfort's setting and each section), and `error` while the car helper keeps failing (`lib/helper.js`:
  three failed runs in a row before the car confirmed its subscriptions, or a missing binary; `detail` its exit
  code and last stderr line), over either seat. The helper runs while either seat is on; switched off on the last
  on seat (or master off, or shutdown) during a move, it keeps the helper until the core's STOP for both seats is
  answered and confirmed (5 s at most). Settings (settings version 3, a file from before reads as off):
  `easyExit.enabled` (default off), `exitMode` (`automatic` default, `fixed`), `moveBack` (`little`, `medium`
  default, `max`), `saveAllAxes` (default off), `exitPosition` (null until saved), `passenger` (its `enabled`
  default off, `exitMode`, `moveBack`, `saveAllAxes`, `exitPosition`; an invalid part falls back safely to the
  passenger part off with defaults), `rearBlock` (default on, shared), `returnIfMoved` (default on, shared),
  `shadow` (default **on**; only exactly `false` lets motors run). Answers the command
  `saveExitPosition` with `seat` `"driver"` (default) or `"passenger"`: the core reads that seat, and fore-aft and
  height (all four axes with that seat's `saveAllAxes`) are saved as that seat's `exitPosition`; in shadow mode the
  real seat position (that seat's virtual offset removed) is saved. The answer's patch is built from the settings
  as they are when the seat answers (a change made while it reads, e.g. switching the passenger seat off, is not
  put back). Refused while easy exit is off for that seat.
  In shadow mode every line from the core reaches the helper through one place (`sendLine`): only `sub` lines and
  exact gateway calls to a seat that is on (or whose switched-off move is still ending) for the position read
  (`22 d7 02`) or the two sessions (`10 03`, `10 01`) pass; a call to a seat that is off (and no move of it runs)
  is blocked; motor jobs and STOPs are answered by
  `lib/easy-exit/shadow.js` with one virtual seat per seat; everything else (malformed lines, other units, unknown
  requests, `urgent` except a STOP) is blocked, logged loudly and answered with `error <id> …`. The persisted core
  state and both seats' virtual offsets live together in `easy-exit-shadow.json` (`AUTOMATIONS_EASY_EXIT_SHADOW_STATE`,
  default beside `easy-exit.json`); a file from before the passenger seat has a flat driver offset and loads with
  the passenger off; the real `easy-exit.json` is never read, written or deleted in shadow mode. Changing `shadow`
  re-initialises the core from the right file (refused unless both seats are already off and no move of either runs,
  and not with `enabled: true` or `passenger.enabled: true` in the same `set`); going back to real mode deletes the
  shadow state file; when a seat's persisted state no longer has a sitting position (its return finished or it was
  dropped), that seat's virtual offset is reset to 0 on every axis before saving, so its next exit starts from the
  real seat. While the helper is down, motor jobs and STOPs are dropped and logged like in live mode, with no
  synthesised answer and no virtual movement; a helper restart mid-move is left to the core, as in live mode.
  Both modes write the same decision log `easy-exit.log` (`AUTOMATIONS_EASY_EXIT_LOG`, default beside
  `easy-exit.json`): service start with the mode (`mode shadow` / `mode live`) and version, mode changes, core log
  lines, status and deciding car-signal changes (both seats' belts, occupancy and doors; passenger entries carry
  the `passenger: ` prefix and the driver's existing lines are unchanged), motor job sequences (repeats summarised;
  `would send` in shadow mode, `sent` in live mode, `not sent: helper down` when dropped) with real positions (plus
  virtual positions in shadow mode, real only in live), and the real position at the start and end of each move. It is appended with ISO
  wall-clock times, rotated at 256 KB to one `.1`, entries buffered during a move and written when it ends; lines
  that fail to write (the disk is remounted read-only just before the car sleeps) are kept in memory, bounded at 200
  (oldest dropped, noted in the file), and written in order with their original time stamps before the next line
  that can be written, on that next write (no timer); live
  mode sends lines to the helper before logging anything, and every logging call is wrapped so a failed or throwing
  logger cannot stop or delay a STOP (or throw into the feature).
- **Comfort's easy exit** (`lib/easy-exit.js`, spec D9): Comfort (`iteriodev-comfort`, the Seats app's tool) may
  stay installed, but its easy exit and ours must not both run. While the master switch is on, the backend reads
  Comfort's setting from its data file (`AUTOMATIONS_COMFORT_DATA`, default `/var/opt/iteriodev-comfort/data.json`)
  at start and every 2 s (`AUTOMATIONS_COMFORT_POLL_MS`), and hands each change to the core; it reads it afresh and
  feeds the core again whenever the poll starts after the master switch comes back on (and after a re-initialisation).
  While it is on, easy
  exit reports `comfort`, whether ours is switched on or not; a running move stops (STOP) and the sitting position
  is kept; the car helper is stopped; `set` with `enabled: true` is refused (`Comfort's easy exit is on`, read
  afresh). Ours keeps its own setting, so switching Comfort's off brings it back (ready, or out with the kept sitting
  position). Where Comfort keeps it:
  - `settings.easyExit`, a boolean, in that file: one line of JSON (`{"ambient":…,"exit":{"driver":{…},"passenger":null},…,"settings":{"easyExit":false}}`),
    root-owned, mode 0644, one switch for both seats. Comfort writes it by temp file and rename, after every change
    of any of its data, so the backend reads the file and compares the value rather than watching the mtime.
  - Comfort counts it as **on unless it is exactly `false`**: a missing file, a file that isn't JSON (a 0-byte one
    was seen at visit 3) or no `settings` read as on. The backend reads it the same way, and an unreadable file as
    on too. **Choice:** with no Comfort folder (`/var/opt/iteriodev-comfort`), Comfort isn't installed and counts as
    off. The backend checks only the switch; Comfort also needs a saved exit pose (`exit.driver`) before its
    automatic exit runs, so this is the conservative reading.
  - Confirmed for Comfort 0.6.7, the version on the car: the key and shape in every copy of the car's file from
    the visits (on at visit 1, off at visits 2 and 3), and the rule and the write in Comfort 0.6.7's own source (the
    workspace's `research/docs/comfort-tool.md`, "The easy exit setting in data.json"). Not known: the value on the
    car now (on at visit 4, by Comfort's behaviour).
- `lib/easy-exit/`: easy exit's **pure core**, no clock, timers or I/O; `core.js` is its one interface,
  `init(opts)` and `step(state, input) → { state, out }` (inputs and outputs in its header):
  - `core.js`: the state machine per seat (driver result at the top level, passenger nested under `passenger` in
    state, status, persist and out; spec states disabled, idle, exiting, out, returning, fault; disabled by our
    switch, the master switch or Comfort's easy exit, and back once a stopped move's STOP is answered), the saved state
    restored at `init` (`{ automatic, rearBelt, sitting, out }`, and the same plus `rearBelt` nested under
    `passenger`; an invalid passenger part restores nothing), "an automatic" learned the first time gear P is heard and
    saved at once, the wake check (the wall clock jumping against the monotonic one, which pauses while the head
    unit sleeps, makes every reading stale except the remote-start value, D39; a jump of at most 60 s within 5 s of
    a wake is the clock being corrected and keeps them, D42), the driver's return event with the door open
    remembered until the door shuts (`doorWait`, detail `returns when the door shuts`; then the driver still
    buckled or the car on and no remote start; forgotten at a switch-off, a wake, a helper restart, a seat switch or
    memory press, Disabled or leaving Out, D40), the Out hint (detail `buckle again`, D44: Out with no other
    detail while that seat's belt is heard 1, its door shut and the car standing, the driver's also with the car on,
    remote start or not; only published, no write or move; a tick drops it when gear P goes stale), the rear passenger block per seat (`blocked` at the switch-off for the
    driver / at the standing check for the passenger by its rear belt heard buckled now or remembered from during
    the drive, D32/D36; it persists per seat, clears only at a switch-on after the car was off, and blocks only the
    exit; a stop during the exit), the passenger's exit waiting for standing while unbuckled and occupied,
    rechecked then (a new buckle, disabling, master off, Comfort, helper loss or wake drops the wait), the
    interruptions (a switch-on or losing standing stop the driver's exit; the door opening stops that seat's return;
    a switch-on does not return the passenger; unbuckling during a passenger return re-exits from the first sitting
    position once standing;
    a rearward drive only while standing and no rear passenger, else held for the next standstill; "return even if
    the seat was moved" checked as the return starts), the seat switch signal per seat (`0xb512 0x8017` driver,
    `0xb512 0x8015` passenger: any switch byte or byte 9 held: a press stops that seat's running move as the seat
    switch in every phase with one abort, STOP and `switched`, also after a failed move's STOPs, so no retry, no
    Fault count and nothing learned; one seat's switch never stops, blocks or cancels the other; a switch held when
    a move of that seat would start refuses that start — the exit, the passenger's waiting exit, the return and a
    retry — keeping the state and any sitting position; a press while the rest of a return waits (D17) cancels
    the rest like the door opening, also while driving and as a held level, Out keeping the sitting position
    (Idle drops it with "Return even if the seat was moved" off) until the next return event; a press after the
    return's motors were confirmed stopped, while only the session closes, ends as a finished return (Idle,
    sitting dropped) in both settings without remembering it in `returned`; the held state is unknown again after a
    sleep or helper restart; **not yet tested on a car**),
    Fault (per seat: three failed moves in a row, a try again after each
    where that seat's move could start now, cleared by a switch-on or switching that seat off and on; a stop heard
    while a failed move is still ending wins over the try again; one seat's fault leaves the other working), and
    the glue. When a return finishes it remembers, per axis in memory (not persisted), both
    the true sitting position it was returning to and the final position read where the seat really stopped; at the
    next exit's first read, a position within 2 counts (read noise, `SITTING_TOLERANCE`) of where the return stopped
    keeps that remembered sitting position (however far the return missed its target), while a larger change is the
    driver moving the seat and the new position counts. Memory 1 or 2 heard held (`0xb512 0x8017` byte 9 = `01` or
    `02`, `seatMemDR` = 1 or 2, also first heard held) drops that memory so the next exit takes the seat's real
    position; during an exit whose sitting position has not been read yet the drop waits until that exit ends, so
    the exit's own sitting position still uses it, and a press during a return never leaves it set (not yet tested
    on a car). A return that failed, was stopped or found the seat moved does not set this memory. A driver
    profile change (D38, ticket 18; not yet tested on a car): the driver's exit saves the profile number heard at
    its start (persisted as `profile`); a known number (0-6, 10) heard later that differs cancels the return in both
    settings of "Return even if the seat was moved" (Out, Disabled, Fault: the sitting position is dropped at once;
    a running exit or return is stopped and the sitting position dropped when it has ended, no try again), and
    any change of the last known number drops the remembered sitting position from the last return;
  - `signals.js`: the car's events decoded (VehicleCondition byte 5, gear, speed, parking brake, the driver's and
    passenger's, rear-left and rear-right belts with their CRC, passenger occupancy from the same belts message
    (exactly 3 is occupied), both doors, remote start active, both seat switch signals `0xb512 0x8017` (driver)
    and `0xb512 0x8015` (passenger): 15 bytes with the same layout, bytes 0-3 fore-aft/height/backrest/tilt
    (`01`/`02` each), byte 9 memory button (`01`/`02`, driver only); any non-zero byte 0-3 or 9 is held, bytes 4-8
    all `00` with those zero is released, a non-zero byte 4-8 alone is unknown, bytes 10-14 are ignored;
    `seatMemDR` is the driver's byte 9: 0, 1, 2 or null for any other value; the active driver profile number
    `0x100b 0x8004` byte 0 as `profile`, with `knownProfile(v)` true for 0-6 and 10) and the edges: switched off,
    switched on (remote only while the remote start is heard active, D39), driver buckled (also 0, then only
    unknown values, 3, a bad CRC or nothing, then 1 within 30 s of the last 0: `late: true`, D41), passenger
    buckled/unbuckled, rear belts, both doors opened, a seat switch press per seat (released to held; a first-heard
    held value is no edge but its held level counts), a driver memory button press (released to 1 or 2, with its
    button); `standing()`: the last speed heard under 0.5 km/h and,
    on an automatic (gear P ever seen) gear P heard within 2 s; a car never seen in P (a manual, or one that
    reports gears but never P) stands on the speed alone (spec D29; the parking brake is not used); unheard means
    not standing, engine speed is never used; door shut per seat; rear belt buckled per seat (1; 2 is no seat
    fitted); passenger occupied (3); `seatHeld(car, seat)` (that seat's switch heard held now; driver by
    default); `memoryPressed(car)` (driver memory 1 or 2 heard held now); `switchText(bytes)` (human text of what
    the payload holds, e.g. `fore-aft forward, height down` or `byte 5 = 01 (unknown)`);
  - `motion.js`: the seat motion controller (one instance per seat, its module unit and request tag; STOP planned
    against the other seat's traffic when both move): axes to their targets, at most two motors at once (the second axis
    started so the two end ~0.6 s apart), steered by position, each job re-sent within 500 ms, each axis' STOP
    (`urgent` in the line protocol, but link.js sends them one at a time) early by its coast, one round trip and
    the wait behind another STOP (sent at a tick between reads when due), speed measured live from the reads and
    learned with the coast per axis and direction; after a STOP's answer two position reads confirm the axis
    stands still (STOP again if it still moves; the move ends only once it stands still or with a clear failure);
    a fore-aft axis without progress (< 10 counts, or < 30 % of the expected progress, for 600 ms) standing still
    at its end stop = done, another axis = failed, too little progress without standing still or movement back
    against the drive = the seat switch (aborting the move: STOP, no further motor job, whatever the driver does
    next; a 200-400 ms tap counts). A fore-aft axis that has only just stopped without going back is left until the
    next read tells the end stop from a tap; an axis that still moves after three answered STOPs is the switch held
    the way we drove (no failure, no try again). These position checks remain the fallback for anything the
    signal does not cover (other values, bytes 4-8, the memory SET button) and when the signal is absent; the
    car's seat switch signal calls
    `seatSwitch()` directly (aborted + switched, no learning, in every phase). A deadline on every move, the
    session closed; it asks before every rearward
    fore-aft job whether it may (held otherwise), and stops the move when the seat moves by itself (the seat
    switch: an axis it doesn't drive leaving its place, or a driven one going back, 4 counts or more);
  - `link.js`: helper requests with ids and both seat modules' UDS requests through one shared gateway queue, one
    at a time (car-tested at visit 6: the gateway does not queue, a request sent while another is unanswered is
    dropped silently), with answer matching by the request's unit (`0x6D` driver / `0x6E` passenger), NRC 0x78 and
    timeouts; a STOP for either seat waits for the answer in flight (or 500 ms, then goes out anyway), goes out in
    the same step as that answer arrives and before anything queued for either seat, cancels its seat's queued
    motor jobs, and an unanswered STOP is resent every 700 ms (two round trips where the gateway is slow) until
    answered or a 4 s overall bound (a STOP can take 2.8 s under load); a late answer to a request given up for a
    STOP is not taken for the STOP's; with both seats on, non-urgent requests are issued by link.pump after the
    core handles answers and held back while the other seat has a STOP planned within a round trip, and a request
    whose tag was dropped while active stays as an orphan until its answer or deadline (with the passenger never
    on, the old immediate order is kept exactly);
  - `protocol.js`: the helper's line protocol and the diagnostic frames (`docs/automations-protocol.md`);
  - `shadow.js`: shadow mode's pure cut-off and two virtual seats: the allowlist (`sub` and exact gateway calls to
    a seat that is on (or whose switched-off move is still ending) for position read/session pass; a seat that is
    off and has no move is blocked; motor jobs and STOPs never do), each seat's virtual offset per axis moved at `motion.js`/`sim-car.js` speeds with coast and
    the module's own 3 s stop, synthesized `ok <id>` and gateway event answers about 200 ms later, position answers
    with that seat's offset added, and `helperDown` clearing pending answers, actions and motors. No clock, timers or
    I/O: times are passed in and `wakeAt` says when to wake; its virtual seats know no end stops or obstructions;
  - `decision-log.js`: the bounded decision log file for both modes (append, ISO wall-clock lines, 256 KB then one
    `.1`, buffered while a move runs; lines that fail to write—the disk is read-only around a wake—are kept in memory,
    at most 200 with the oldest dropped and a note saying how many, and written in order with their original time
    stamps before the next line that can be written; no timer, the next write is enough; the warning is logged once
    per failure period) and the car-signal change tracker (changes only, speed only across the 0.5 km/h standing
    threshold).
- `lib/settings.js`: `settings.json` (on the car `/var/opt/automations/settings.json`), written atomically
  (temp file, fsync, rename, fsync of the folder); owns the file's `version` and `master`, each feature module reads
  its own section; unknown fields are kept; a broken file means defaults (off, medium);
  a missing or unknown `rollerRemap.acceleration` means `medium`. Settings version 2: a version-1 file (service 0.1.0
  and 0.1.1) has its level carried over (`low`, `medium`, `high` → `medium`, `off` stays) and, without
  `rollerRemap.enabled`, stays on (0.1.1's default); in a version-2 file a missing `enabled` means off.
- `lib/server.js`: `/run/automations/ctl.sock`, mode 0666, newline-delimited JSON, state on connect and after
  every change (coalesced to one per 100 ms). Transport only: `set` lines and other commands (`saveExitPosition`,
  answered when done) go whole to `lib/backend.js`, which hands a command to the feature that has it
  (`commands`) and saves the settings it returns as a `set` would.
- `lib/helper.js`: runs the helper, restarts it with backoff (1 s doubling to 30 s; reset after 30 s up or once it
  reaches the AudioManager). Status from its stderr: `CommandControl available` = `active`, otherwise
  `starting`; 3 failures in a row without reaching `active` = `error` (detail: exit code and last stderr line).
  On stop: SIGTERM, SIGKILL after 3 s. Started as `roller-remap-helper --accel <level> --control-stdin`; a level
  changed while it runs goes to its stdin as `accel <level>` (no restart), and its `acceleration <level>` line is
  reported back as `accelerationApplied`.
- Master switch (`master.enabled`, default on; old settings files without it read as on): off stops the helper,
  then writes the flag file `/var/opt/automations/hook-disabled` atomically (`AUTOMATIONS_HOOK_FLAG` for tests), and
  refuses feature `set`s (`master off`); every feature reports `master-off`. On removes the flag and starts the
  enabled features. `master.hookLoaded` comes from the HMI's maps; `restartNeeded` is on but not loaded. The flag
  matters only to the hand install's guard (`preload/guard.sh`); the Store's guard ignores it, and with the helper
  stopped the loaded hook passes everything on. A feature toggle never needs a restart.
- `lib/hook.js`: `HookWatcher` (`master.hookLoaded`, and `rollerRemap`'s `no-hook`): `no-hook` unless
  `/proc/<HmiMain3D pid>/maps` lists `libroller-remap-hook.so` (re-read every 5 s;
  no HMI process also counts as `no-hook`). It wins over `error`/`starting`/`active`; the helper runs anyway.

## Test

```
test/node8.sh           # the check: the three suites below on the car's Node 8.16.2 in Docker (node:8.16.2-slim)
```

Node 8 is the check: a ticket's results are `test/node8.sh` (and the app's suite, below), never a run on the Mac's
Node. `node8.sh` runs core, random and process tests one after the other, one `docker run --rm` each with its own cap
(30, 100 and 400 s, about twice their times on Node 8: 10, 45 (over 6 workers) and 185 s; `NODE8_CAP_CORE`, `NODE8_CAP_RANDOM`,
`NODE8_CAP_PROCESS` override them). It stops at the first failing suite with its exit status and ends on
`node8.sh: <suite> failed (exit <N>): <the suite's FAILED line>`; when a cap runs out it prints `node8.sh: TIMED OUT
after <N> s in <suite>; its last line: <...>` and exits 124; a clean run ends with `node8.sh: all three suites
passed`. No container is left behind, interrupted or not. Arguments go to `test/test.js`. The same files run on the
Mac's Node (`node test/test.js` and the two below) as a quick loop while writing, not as a result.

CI (`.github/workflows/test.yml` at the repo root) runs the same three suites and the app's on every push, each in
its own job on `node:8.16.2-slim` with its own cap (core 5, random 15, process 12, app 5 minutes), on GitHub's
x86_64 runners, the car's architecture; a Mac's colima runs the image as arm64. A red job names its suite.

The core and process suites end on one line that is enough alone, so a run cut with `tail -1` or `grep` keeps it:
`PASSED: 62 passed, 0 failed (node v8.16.2)`, or `FAILED: 61 passed, 1 failed: <test name> [<first line of its
error>] (node v8.16.2)`, which names at most five failed tests, then `and N more` (the core suite says `core, node`). The error's line says which wait
timed out (`timed out waiting: first state`). The app's suite ends the same way (its README).

The real `automations.js` against `test/fake-helper.js` (stands in for the binary) and a fake `/proc` tree, plus
`lib/backend.js` in-process with two fake feature modules (the master switch and `set` over every feature), plus
easy exit's process seam (wiring only) against `test/fake-car-helper.js`, including shadow mode's cut-off, state
files, restart/return, helper death in both modes, live and shadow decision logging, a throwing logger, settings, and
the passenger seat's settings, 0x6E-only exit/return, no 0x6E traffic with the passenger off, saveExitPosition per
seat (and its patch built from current settings after the seat is switched off), shadow for both, switching either
seat off mid-move still passing its finishing reads/session close (and nothing to 0x6E when never on), and
master/Comfort stopping both: 62 tests. The app's page tests (`tools/test.js` in `apps/automations/`, on
`node:8.16.2-slim` as its README shows): 54 tests (the Passenger seat row, status, exit position settings, older backend greyed).

```
node test/easy-exit/core-test.js    # easy exit's core seam (also run by test/node8.sh)
node test/easy-exit/random-test.js  # its invariants over random sequences (also run by test/node8.sh): the gate before a PR
node test/easy-exit/random-test.js --quick   # 200 runs, coverage reported, not asserted: while a change is in progress
node test/easy-exit/random-test-test.js      # random-test.js itself: workers, --quick, failures (a few seconds)
```

Easy exit's behaviour is tested at its **core seam**: `lib/easy-exit/core.js` driven with helper lines and explicit
times against a simulated car (`test/easy-exit/`):
- `sim-car.js`: a small car in virtual time, speaking the helper's side of the line protocol: VehicleCondition,
  gear (every 500 ms), speed (every 20 ms while rolling, a final 0), parking brake, and two seat modules (`0x6D`
  driver, `0x6E` passenger, each with its own position, hall counters, jobs and STOPs) that answer after ~200 ms,
  through one gateway that by default does not queue (car-tested at visit 6): a request arriving while another is
  unanswered is dropped, not carried out and not answered (`car.dropped`; `gatewayQueue: true` keeps the old
  queueing); `stopMs` makes a STOP's answer take longer (2.8 s under load) and `stopsIgnored` answers a STOP without
  stopping the motor; moves each axis at its measured speeds per direction (`rates`; the passenger's engine-off
  speeds), has end stops (`ends`), starts ~100 ms late, coasts ~6 counts and stops by itself 3 s after the last job
  (`car.jobs`, `seatAt(t)`, `motorsAt(t)`, `maxMotors`; `seat: 'driver' | 'passenger'`); the seat switch and the
  module's own moves (a fold): `seatSwitch(axis, dir, t, ms)`, `driveTo(axis, to, t)`, which a job or STOP doesn't
  override while held, and once released a later job from us drives the seat again; the belts message (every
  200 ms, both front and both rear belts, passenger occupancy, CRC and alive counter as the car's), the doors (every
  5 s and on change) and remote start (`set({ beltDR, beltPS, beltRL, beltRR, occPS, doorDR, doorPS, remoteStart,
  seatDR, seatPS, seatFA, seatMem1 })`); both seat switch signals `0xb512 0x8017` (driver) and `0xb512 0x8015`
  (passenger) on subscribe and on change (`set({ seatDR, seatPS })`: `[byteIndex, value]` pairs held in the
  15-byte payload, bytes 10-14 `01`; `seatFA` / `seatMem1` stay aliases for byte 0 = `02` / byte 9 = `01`;
  `quiet` keeps them from sending, `refuseSubs` / `silentSubs` make their subscription answer `error` / never
  answer), while
  `seatSwitch()` moves the seat without it so the position fallback tests stay fallback tests; `quiet` keeps
  signals it should leave to a replayed recording,
  `quiet(keys, on)` silences them mid-run; `sleep(t)` / `wake(t)`: a head-unit sleep (silent, undelivered signal
  events lost) and the wake (every subscribed signal again, the condition first, the gear 30 ms later, the seat
  switch signal at 220 ms, the brake and speed 280 ms later, as visit 4; `noWakeResend: ['remote']` leaves the
  remote-start value out unless it changed during the sleep, as the car does, visit 8);
- `harness.js`: runs the core against a `SimCar`, every line at its time, ticks when the core asks; scripts car
  changes with `at(t, fn)`; replays a car capture beside the sim car (`loadRecording`, `replay`), `sleep(t, ms)` for
  a head-unit sleep (the car sleeps, the wall clock jumps, the car wakes 1 s later; `wallShift` by hand);
  `observe(fn)` sees every core step; collects statuses, persists, sent lines and logs;
- `fixtures/visit4-remote-start.tsv`: the visit-4 remote start capture, trimmed to the signals the core
  subscribes to (its header has the timeline);
- `fixtures/visit2-drive.tsv`: the visit-2 drive: condition, gear, speed (thinned above 2 km/h),
  parking brake and doors (its header has the timeline);
- `core-test.js`: the tests (166), among them ticket 20's (D39-D43: a switch-on after a sleep with the remote
  start not sent again returns the seat, also with R or D engaged 0.5 s after the return started; a remote start
  heard before the sleep is kept; the door-open trigger for buckle and switch-on, its conditions at the shut and
  every event that forgets it; the belt through unknown values, as unit tests and as visit 8's R; the clock
  correction after a wake; a wake after buckling and switching on moving nothing), the spec's state machine table
  as a state x event matrix, the seat switch signal decoding unit tests (every byte and direction on both seats,
  unknown bytes, short payloads, edges, `seatHeld` per seat, `memoryPressed`, `switchText`) and core tests (every
  switch value per seat, visit 8 M9's forward tap included, held in/against the drive direction, memory 1 and 2,
  held at move starts both seats, a press cancelling the rest of a return both seats, the last phase of a return,
  failing moves, values never captured like byte 5, optional subscription, sleep/helper restart), memory 1 and 2
  dropping the remembered sitting position (return landing short, visit 7 M9-M11,
  first heard held, a press during an exit or return, a fore-aft press keeping it, a passenger byte-9 press keeping
  it), the driver profile change (ticket 18: while Out, during the exit and the return, away and back, both
  "Return even if the seat was moved" settings, Disabled, a stopping return, a return waiting for the door
  (D40), 14/15/none, saved state and older
  files, sleep and wake, the optional subscription, the remembered return), the passenger seat (belt/occupancy
  exit, waiting for standing, return only on buckle with the door shut,
  switch-on stopping the exit and never returning, buckles during exit/return, rear-right block and memory,
  passenger switch values stopping its exit and return, held at exit/return starts, cancelling the waiting rest,
  one seat's switch never touching the other, 0x6E-only traffic and no request to 0x6D,
  independent faults/doors/positions, saved state and old files, invalid part, shadow and decision log), the
  review fix-17 cases A-E and belt-by-level stops (through unknown; buckled/unbuckled again while a stopped move
  ends; waiting exit dropped without an edge; waiting rearward rest cancelled; Automatic noForward; retries against
  the belt value), the shared
  gateway link (one request out, answers by module, STOP for either before queued reads, a passenger-off driver
  equivalence check), and the STOP timing tests: one seat 290 ms in the sim, and the sweep with both seats moving
  measuring the worst one-seat STOP at 298 ms, first STOP with both seats 298 ms and the second 498 ms (one 200 ms
  STOP after the first; bounds 350 ms, +220 ms, +230 ms), and the STOP resend test using the 500 ms wait and the
  700 ms repeat;
- `random-test.js`: the 20 safety invariants (ticket 20 added: the driver's return waits for the door only after
  a return event with the door not shut, starts at the door only with the driver buckled or the car on and no
  remote start, and the trigger never survives a switch-off, a wake, a seat switch press, Disabled or leaving Out;
  a buckle through unknown belt values only within 30 s of a 0 heard since the last wake, checked against the raw
  lines; scripts get in with the door open, belts that go silent and come back unknown, and cars that don't
  re-send the remote start at a wake) over seeded random event sequences (2000 runs by default; the seeds are split
  over `child_process.fork` workers and their counts summed, so the output is a single process's: about 22 s on
  the Mac with 6 workers (79 s serial), 45 s on Node 8 in Docker; workers: `AUTOMATIONS_TEST_JOBS`, 1 = serial,
  else 6 in a container, else this machine's CPUs - 2; `--quick` runs 200 and only reports the coverage; a failure
  prints its lowest failing seed, the script and the core's log; `node test/easy-exit/random-test.js 1 <seed>`
  replays it; `random-test-test.js` tests these): no
  rearward fore-aft motor job goes out unless the car really stands (checked at every job), the sitting position
  is never overwritten while Out or Returning (either seat), no motor job while Fault (cleared only by a switch-on)
  or while Disabled, a remote start never starts a move (D28), every move ends with a STOP or done, a stop during a
  move is never lost to a try again, nothing is written during a move of either seat, after any
  stop on purpose the motors we drive are off within 1 s (4 s when the seat module was silent: its own 3 s stop), no
  motor job goes out for a seat while its own seat switch signal is heard held or after its press until a new move of
  that seat starts, a press never aborts the other seat's running move, a memory 1 or 2 press drops the remembered
  sitting position (at once, or at the end of an exit), no exit starts while the
  belt behind that seat is heard buckled and no rearward fore-aft job of an exit or a return runs more than 0.5 s
  after its buckle was heard, the remembered belts (D32, D36) block their own seat's exit while clearing only at a
  switch-on after an off condition; the passenger-seat invariants cover buckles only with the door shut, occupancy
  exactly 3 before an exit, no passenger move while its easy exit is off, no request to 0x6D from the passenger
  alone, no request to 0x6E with the passenger off, the rear-right block independent of the rear-left, and no
  passenger exit starting unless the belt was last heard as exactly 0 (no return or D17 rest unless exactly 1),
  with scripts containing quick belt bursts while moves are stopping and unknown belt values in between (coverage
  counted per run); the script has rearward returns met by a rear buckle, before or during them. Each run picks
  exit positions too (Automatic at a level, or Fixed to fore-aft and height or all four axes),
  and its script has the seat switch (positions), both seats' seat-switch signals (a random seat and switch value,
  bytes 0-3 or 9, presses and releases), folds and a seat module that stops answering for a while. A new one goes
  into its `INVARIANTS` (`{ name, step(run, input, before, r), end(run) }`, the header says what `run` holds);
- `../fake-car-helper.js`: the same `SimCar` in real time behind stdin/stdout, as the process tests' helper; the
  test changes the car through `FAKE_CAR_CTL` and reads it back from `FAKE_CAR_STATE`.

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

The app sends a drop-down's pick by its row number, so its three setting lists must also be in the order of the items in
`package/rhmiData/uiDescriptions/ID7/uiDescription.json`. The backend's order doesn't matter.

**Stand-ins for the car** (or for its helper). The first three are in this repo, the last two in the workspace:

| Stand-in | Plays | Used by |
|---|---|---|
| `test/easy-exit/sim-car.js` | the signals, the gateway and the seat, in virtual time, behind the helper's line protocol | the core and random tests |
| `test/fake-car-helper.js` | the helper process, around the same `SimCar` | `test/test.js` |
| `native/automations/test/fake_car.cpp` | the SOME/IP services, for the real helper (no seat model) | `native/automations/test/easy_exit_test.sh` |
| `bench/car.js` | the signals, the gateway and the seat, behind `hmictl serve`'s lines | the workspace bench (Comfort and this backend) |
| `bench/fake-easy-exit-helper.js` | the helper process, from its line protocol to `hmictl serve`'s lines | the workspace bench |

- A newly measured signal layout, gateway frame or seat timing goes into `sim-car.js` and `bench/car.js`; a layout or
  frame that `fake_car.cpp` sends goes there too.
- A change to the helper's line protocol goes into the real helper (`native/automations/src/easy_exit_helper.cpp`),
  `lib/easy-exit/protocol.js`, `sim-car.js` (so `fake-car-helper.js` has it) and `bench/fake-easy-exit-helper.js`.

```
sh test/guard_test.sh       # preload/guard.sh on a fake root: boot (strikes, flag file, merged preloads) and check
test/guard-busybox.sh       # the same under BusyBox 1.27 (busybox:1.27.2), the car's sh
```

20 checks each. `check` is testable through `GUARD_PROC`, `GUARD_CHECK_WAIT` and `GUARD_CHECK_ONCE` (see its header).

```
sh visit/test/docker.sh     # the hand install (below) on a fake unit root: Node 8.16.2 + BusyBox 1.27.2, 300 s limit, --rm
```

56 checks: install then uninstall leaves the file list identical (times included), re-runs change nothing, a
failure at five points and a refused remount roll back, the refusals (`/` already read-write, mgu-deploy running or
holding its lock, a foreign `/var/opt/automations`), the installed guard's strikes and master flag, and both visit
scripts ending by themselves with `/run` clean. Fake `mount` and `systemctl` record every call.

## Packaging

The Store installs this from the repo tree (`../../mgu-repo.json`, tool `automations`); the workspace's
`research/docs/store-tool-lifecycle.md` says how the Store reads it.

- `component.json`: an mgu-store tool, files under `/var/opt/automations/current/`, settings beside `versions/`. It
  lists exactly what the Store packs: `automations.js`, every `lib/*.js` and `lib/easy-exit/*.js` (by name: a new one must be added there and
  to `visit/bundle.js`; shadow mode adds `shadow.js` and `decision-log.js`), and `roller-remap-helper` and `easy-exit-helper` (0755) from
  `prebuilt/`; `crashNames` names both helpers. The Store downloads the whole folder but packs only these, so nothing of `visit/`, `preload/` or
  `test/` reaches the unit (`visit/bundle.js` refuses to drift from these modes, and `bench/store-sim.js` in the
  workspace checks each kit's file list).
- `prebuilt/roller-remap-helper`, `prebuilt/easy-exit-helper`: the helpers, built by `../../native/automations/build.sh prebuilt` and committed
  (the Store does not build native code, and a component's `from` can't leave its folder); `build.sh test` checks it
  against a fresh build and `../../native/automations/prebuilt/SHA256SUMS`.
- `systemd/automations.service`: `node /var/opt/automations/current/automations.js`, `RuntimeDirectory=automations
  roller-remap`, `Restart=always`, `LimitCORE=1`, `StandardOutput=journal`.
- `systemd/automations-roller-hook-guard.service.d-automations-before-inputgate.conf`: a drop-in for the Store's
  guard of the hook (`automations-roller-hook`, a preload tool in `mgu-repo.json`), `Before=mgu-inputgate-guard.service`.
  The Store's guard doesn't see inputgate's `EnvironmentFile=`, so inputgate's guard has to run second: it then
  writes both libraries into its env file, the hook first. Without the hook tool installed the drop-in does nothing.
- The hook itself is not in this component: the Store's preload tool installs `libroller-remap-hook.so` with its
  own guard, check unit and HMI drop-in (strikes 2, check after 120 s, healthy after 60 s).
- `preload/`: hand install only (visit 4), never installed by the Store: a `hmi.service` drop-in reading
  `/run/automations-hook.env`, a boot guard with two strikes, the master switch's flag file and a check service
  (adapted from mgu-inputgate's `guard.sh`). Kept bench-tested (above) because `visit/` still uses it.

## Hand install for the first car test (`visit/`)

Issue 09 in the workspace; the plan is the workspace's `.scratch/visits/visit04.md`. Streamed over SSH, nothing
copied to the unit first.

- `bundle.js` (Mac): builds `out/automations-visit.js` (git-ignored), `install.js` with every file inside (base64,
  sha256). Run after `native/automations/build.sh`.
- `install.js` (runs on the unit, `hu 'node - <cmd>' < out/automations-visit.js`): `check` (read-only), `install`
  and `uninstall` (dry runs; `--go` writes), `status`. Writes 29 paths: the Store's layout under
  `/var/opt/automations/` (`versions/<component.json's version>/`, `current`, `visit-manifest.json`) and the three preload units under
  `/etc/systemd/system/` (`/` read-write only for those). Leaves out recmgr's and the crash handler's lists,
  mgu-deploy's state and drop-ins, enable links, and any `systemctl` reload/start/stop. Uninstall removes exactly the
  manifest's paths plus the tool's own files beside `versions/`, and restores the parent folders' times. Its header
  says what each refusal guards against.
- `roller-test.sh` (`hu 'sh -s 180 90 [off|low|medium]' < …`): the helper by hand for a fixed time, with the
  given acceleration (default off, as on visit 4), with `0xB505`/`0xB020`
  subscriptions running on until the second time; ends by itself, removes `/run/roller-remap/` if it made it.
- `backend-run.sh` (`hu 'sh -s 240' < …`): `automations.js` by hand in four steps (feature on, master off, master
  on, feature off); ends by itself.

## Status

Hand-installed once for the first car test (visit 4, 2026-12-13) and removed the same day. Installed from the Store at
visit 5 (2026-12-14, the roller remap). Easy exit (0.2.0) decided
right in shadow mode on the car and moved the seat there and back, but stops on purpose came about 3 s late; 0.2.1
fixes that and passed the parked motion test on the car (visit 7, 2026-12-15). 0.2.2 (the belt memory) and
0.3.0 (the seat switch signal, the memory 1 fix, the passenger seat), 0.3.1 (both seats' switch signals acting
per seat, memory 2), 0.3.2 (the return after a missed event: a switch-on after a sleep, the door shut last, a
belt through unknown), 0.3.3 (a driver-profile change cancels the return) and 0.3.4 (the "buckle again" hint
while Out) are tested off the car only.
Shadow mode is still the default on a fresh install: real seat motion needs `easyExit.shadow` set to `false`; an
update keeps the setting.
