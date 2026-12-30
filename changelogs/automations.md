<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Automations changelog

What changed in the Automations app, its service and its roller hook, one entry per change, newest first, under the date it was merged.
An entry's `Parts:` line names each part it changed and the version that first has it; `scripts/bump.js` fills the versions in ([docs/releasing.md](../docs/releasing.md)).

## 2026-12-29

### One "Roller steps" choice with nine behaviours to compare
Parts: service 0.5.0, app 0.5.0
Service 0.5.0 (works with app 0.5.0; older apps can't change the roller's steps): `rollerRemap.steps` replaces `rollerRemap.acceleration` and `rollerRemap.doubleSteps`, with nine ways of turning roller clicks into volume steps: 1 step (without, with low or with medium acceleration), 2 steps (flat or with acceleration), Button-like (a click after a pause of 250, 400 or 600 ms is 1 step, the rest of a turn 2 each) and 1.5 steps (1, 2, 1, 2 …); every install starts on 1 step with low acceleration (settings version 5).
App 0.5.0 (needs service 0.5.0): "Roller steps" on the Steering wheel page opens a page of the nine, one ticked, each with its own help, in place of "Volume acceleration" and "Double volume steps".

### The roller guard's log lines are kept in a file
Parts: service 0.4.11
Service 0.4.11 (works with apps 0.3.0 to 0.4.6): the service writes what the roller's guard held back (each ignored or limited turn, with its raw value) and the roller helper's start, stop and restarts to `/var/opt/automations/roller.log`, with their time, bounded at 64 KB with one older file; it outlives a sleep, which the journal doesn't, and goes with the tool on uninstall.

### A stray roller turn can't send the volume to maximum
Parts: service 0.4.10
Service 0.4.10 (works with apps 0.3.0 to 0.4.6): the roller's helper ignores a turn notification of more than 10 clicks (a real one carries at most 6), and lets at most 12 clicks up through at once, refilled at 20 a second, so a corrupt or repeated notification can't send the volume to maximum; it logs what it held back.
Turning the roller, even at its fastest, is unchanged.

## 2026-12-25

### Another driver's profile after a sleep counts as a profile change
Parts: service 0.4.9
Service 0.4.9 (works with apps 0.3.0 to 0.4.6): after the head unit slept, a driver profile number other than the last one before the sleep counts as a profile change: the exit on unbuckling waits while the car moves the seat to the new driver's place, or stops if it had already started, instead of moving against it.

## 2026-12-24

### Easy exit starts live, shadow mode off by default
Parts: service 0.4.8
Service 0.4.8 (works with apps 0.3.0 to 0.4.6): easy exit moves the seat on a fresh install, and on an install updated from a version that kept it in shadow mode; shadow mode is off by default and stays a switch for development, set over the protocol (settings version 4).

## 2026-12-21

### The settings selections open in place, like the car's Units menu
Parts: app 0.4.6
App 0.4.6: "Exit position", "Auto move distance" and "Volume acceleration" open their choices in place, like the car's own Units menu, and show their help in the pane; "Auto move distance" is hidden while the exit position is Fixed.
The lists opened and worked on the car in a test build (2026-12-20), without the two rows added in 0.4.4 and 0.4.5.

### Roller press mutes
Parts: service 0.4.7, app 0.4.5, hook 0.2.0
Service 0.4.7 (works with apps 0.3.0 to 0.4.6, shown from 0.4.5 on): `rollerRemap.pressMutes`, off by default: a short press of the roller mutes and unmutes like the volume knob's, a long one does nothing, and turns while it is held are ignored; it needs the roller hook 0.2.0 (`rollerRemap.pressSupported`).
App 0.4.5: "Roller press mutes" on the Steering wheel page: a short press of the roller mutes and unmutes like the volume knob's (needs service 0.4.7, and the roller hook 0.2.0 for the press).
Hook 0.2.0 (works with any service, and the press needs service 0.4.7): the roller's press goes to the helper while "Roller press mutes" is on, and to the iDrive as before otherwise.

### The exit on unbuckling starts at once, and 32768 is a seat position
Parts: service 0.4.6
Service 0.4.6 (works with apps 0.3.0 to 0.4.4): the driver's exit on unbuckling with the door open in P starts at once instead of after 1 s, and a seat position of exactly 32768 is taken as a position instead of failing the move.

### Two volume steps per roller click
Parts: service 0.4.5, app 0.4.4
Service 0.4.5 (works with apps 0.3.0 to 0.4.4, only 0.4.4 shows it): `rollerRemap.doubleSteps`, off by default: each roller click is two volume steps, and Low and Medium speed a fast turn up less.
App 0.4.4: "Double volume steps" on the Steering wheel page: two volume steps per roller click (greyed with a service before 0.4.5; the app still needs only 0.3.0).

## 2026-12-20

### The driver's seat also moves out when unbuckled with the door open in P
Parts: service 0.4.4
Service 0.4.4 (works with apps 0.3.0 to 0.4.3): the driver's seat also moves back when, for 1 s, the driver is unbuckled with the door open in P with the car on or a remote start active, once the car itself isn't moving the seat (a driver profile's position) and not with the backrest folded; buckling during that move brings the seat back, unbuckling forgets a return still waiting, and switching the car on during a remote start returns the seat.

### The half-width pages with the help pane again
Parts: app 0.4.3
App 0.4.3: the half-width pages with the help pane again, now without a help text on the drop-downs, which is what the HMI had refused in 0.4.1; the pane is blank while a drop-down has focus.
The same page description opened on the car in a test build, all four pages (2026-12-20); `tools/build.js --layout full` still builds the full-width pages.

### A sleep is told by /proc/uptime, so a wall-clock step keeps the readings
Parts: service 0.4.3
Service 0.4.3 (works with apps 0.3.0 to 0.4.3): a sleep of the head unit is told by `/proc/uptime` against the monotonic clock, so a step of the wall clock (the car sets it by whole seconds, also with no sleep) no longer drops the readings: a switch-off in P after one exits again; the step is logged.

### The full-width pages again, the half-width description refused by the car
Parts: app 0.4.2
App 0.4.2: the full-width pages of 0.4.0 again, with 0.4.1's rows and texts, so the app opens; the half-width pages stay in the source (`ui/half/`, `tools/build.js --layout half`).

### A return waits while the seat module moves the seat after a backrest fold
Parts: service 0.4.2
Service 0.4.2 (works with apps 0.3.0 to 0.4.1): a return waits while the seat module moves that seat by itself after a backrest fold (its own positions `0xB512 0x800a` / `0x8007`, and the fold in the Check Control list `0xB51B 0x801c`, both optional), for at most 20 s; a fold heard during any move of that seat stops it; with one seat on, a move that ran out of time no longer sends its try again beside its last unanswered request.

### Half-width pages with a help pane
Parts: app 0.4.1
App 0.4.1: every page is a half-width list with a help pane on the right, like the car's own settings pages.
The rows have short labels, a status row shows a short word ("Easy exit · Out"), and the pane explains the focused row and what its status means; `tools/build.js --layout full` still builds the full-width pages of 0.4.0.
On the car 0.4.1 didn't open: the HMI refused its half-width page description when the app started (`INVALID_PARAMETER`); 0.4.2 opens again, and 0.4.3 brings the half-width pages back in a form the HMI takes.

### A front backrest fold during an exit stops it
Parts: service 0.4.1
Service 0.4.1 (works with apps 0.3.0 to 0.4.0): a front backrest folded during either seat's exit, seen as the seat driving forward by itself, stops the exit as the seat switch does, whatever "Disabled with rear passengers" says, and the log names it as a fold.

### The settings in pages: Driver seat, Passenger seat, Steering wheel
Parts: app 0.4.0
App 0.4.0: the pages are by place (Driver seat, Passenger seat and Steering wheel under the main page), and a status shows in its own row ("Easy exit · Ready").
Each seat has its own "Disabled with rear passengers" and "Return even if the seat was moved"; the passenger's are greyed with a service before 0.4.0 (the app still needs only 0.3.0).
With the exit position on Automatic, "Save current position as exit position" and "Save all axes" are hidden rather than greyed.

## 2026-12-19

### Each seat has its own rear-passenger block and return-if-moved
Parts: service 0.4.0
Service 0.4.0 (works with apps 0.3.0 to 0.3.2, which set the driver's only): each seat has its own "Disabled with rear passengers" and "Return even if the seat was moved" (`easyExit.passenger.rearBlock`, `.returnIfMoved`); the passenger's start from the shared values once.

### The driver's restored Out is kept only at its out position
Parts: service 0.3.6
Service 0.3.6 (works with apps 0.3.0 to 0.3.2): the driver's Out kept from before easy exit was off, or from before a service start, comes back only if the seat is still where the exit left it; a seat moved meanwhile (a driver-profile recall, the seat switch) is no longer returned.

### Code comments describe each part
Parts: service 0.3.5
Service 0.3.5 (comments only, no change in behaviour; works with the same apps as 0.3.4): code comments describe what each part does and point at the protocol doc.

### "Out: unbuckle and buckle to return"
Parts: service 0.3.4, app 0.3.2
Service 0.3.4 (app 0.3.2 shows its hint, apps 0.3.0 and 0.3.1 show "Out"): Out gets the detail `buckle again` when nothing new will return the seat.
App 0.3.2: "Out: unbuckle and buckle to return" when nothing new will return the seat, for both seats (shown with service 0.3.4; still needs only 0.3.0).

## 2026-12-18

### A driver-profile change cancels the return
Parts: service 0.3.3
Service 0.3.3 (works with app 0.3.0 and 0.3.1): a driver-profile change cancels the driver's return (`0x100b 0x8004`, an optional subscription; saved state key `profile`).

### The seat returns after a missed event
Parts: service 0.3.2, app 0.3.1
Service 0.3.2 (app 0.3.1 shows its new hint, app 0.3.0 works with it): the driver's seat no longer stays Out when its return event was missed: a switch-on after a head-unit sleep, a buckle or switch-on with the door open, a buckle heard through unknown belt values.
App 0.3.1: "Out, returns when the door shuts" while the seat waits for the driver's door (shown with service 0.3.2; still needs only 0.3.0).

### All seat switch presses, and memory 2
Parts: service 0.3.1
Service 0.3.1 (app 0.3.0 works with it unchanged): both seats' switch signals (`0xB512 0x8017`, `0xB512 0x8015`) are decoded completely, each seat's switch acts on that seat only, and memory 2 drops the remembered sitting position like memory 1.

## 2026-12-16

### The seat switch signal, a memory 1 fix, and the passenger seat
Parts: service 0.3.0, app 0.3.0
Service 0.3.0 (app 0.3.0 needs it): easy exit recognizes the driver's seat switch from the car's own `0xB512 0x8017` signal, and a memory 1 press drops the remembered sitting position from the last return.
It also adds the passenger seat (`easyExit.passenger`, off by default).
App 0.3.0: the passenger seat's rows on the Easy exit page (needs service 0.3.0).

### The rear passenger block remembers the belt
Parts: service 0.2.2
Service 0.2.2 makes "Disabled with rear passengers" remember a rear-left belt heard buckled until the next switch-on after the car was off, so a passenger who unbuckles before the switch-off still blocks the exit.

## 2026-12-15

### Stops on purpose stop the seat at once
Parts: service 0.2.1
Service 0.2.1 fixes what easy exit's first real moves on a car showed: a stop on purpose now stops the seat right away (it was sent beside an unanswered request, which the car's gateway drops), a brief tap of the seat switch ends the move, the sitting position no longer drifts from trip to trip, and log lines from around a sleep are no longer lost.
Its stops passed on the car at visit 7 (2026-12-15).

### The Easy exit page no longer opens blank
Parts: app 0.2.1
App 0.2.1 sends both pages'.

### Easy exit, the driver's seat
Parts: service 0.2.0, app 0.2.0
Service 0.2.0 adds easy exit (off until switched on; settings version 3) and its car helper, `easy-exit-helper`; app 0.2.0 needs it.
App 0.2.0: the Easy exit page (needs service 0.2.0); on the car it opened blank, because only the main page's rows were sent to the HMI (`updateResources` per state).

## 2026-12-13

### Acceleration levels Off / Low / Medium
Parts: service 0.1.2, app 0.1.6
Service 0.1.2 (2026-12-14): the levels are off / low / medium: medium is the curve picked on the car at visit 5 (then called low), low is a new, gentler one, and high is gone.
`rollerRemap` is off on a fresh install again (0.1.1 had it on while the app couldn't open its page); settings version 2 carries an older file over.
App 0.1.6: the levels are Off / Low / Medium (needs service 0.1.2).

### The app declares the proxies the SDK builds at start
Parts: app 0.1.5
App 0.1.5 declares the same proxies as `robertn_waze_cluster` (adds `Provisioning`, `Vehicle`, `EnvironmentalInformation`, `SessionManager`, `HMIContext`); a test checks every proxy the SDK builds at start.
0.1.5 opened and worked on the car (2026-12-14), every control tested.

### The app no longer overwrites the SDK's own _shutdown
Parts: app 0.1.4
App 0.1.4 renamed it and got further, then failed when the SDK built its `Provisioning` proxy: the unit copies a SOME/IP interface file into the app only for what `manifest.json` declares.

### The app declares the SDK's start proxies
Parts: app 0.1.3
App 0.1.3 fixed that and then failed in the SDK's start on `this._shutdown.bind` (our app had overwritten the SDK's own `_shutdown`; seen in the app's `/tmp` log).

### The Store takes the built app
Parts: app 0.1.2
App 0.1.2 was installed from the Store and never opened its page (the start hung on proxies the manifest lacked).
