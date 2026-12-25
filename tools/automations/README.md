<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Automations service

The background service behind the [Automations app](../../apps/automations/).
It runs as root on the head unit, keeps the app's settings, and does the actual work:

- **Roller as volume knob:** runs the volume helper while the feature is on, with the chosen acceleration (Off, Low, Medium) and one or two volume steps per click; optionally a short press of the roller mutes and unmutes.
- **Easy exit:** moves the driver's seat back when the car is switched off, or when the driver unbuckles and opens the door in P, and returns it when the driver is back; the passenger's seat (off by default) follows the passenger's belt.
  For development it has a shadow mode, off by default and set only over the protocol: it decides what it would do and logs it, but sends no motor command.

The app talks to it over a local socket ([protocol](../../docs/automations-protocol.md)).
Plain Node, no dependencies, written for the head unit's Node 8.16.2.
The Store installs it as **Automations service** (`automations`) together with the app.

**Test:** `node scripts/test-all.js` from the repo root (every suite on Node 8.16.2 in Docker).

**More:** what each file does, the tests, packaging and the hand install are in [docs/automations-backend.md](../../docs/automations-backend.md).

## Versions

**0.1.2** (2026-12-14): the levels are off / low / medium: medium is the curve picked on the car at visit 5 (then called low), low is a new, gentler one, and high is gone.
`rollerRemap` is off on a fresh install again (0.1.1 had it on while the app couldn't open its page); settings version 2 carries an older file over.
**0.2.0** adds easy exit (off until switched on; settings version 3) and its car helper, `easy-exit-helper`; app 0.2.0 needs it.
**0.2.1** fixes what easy exit's first real moves on a car showed: a stop on purpose now stops the seat right away (it was sent beside an unanswered request, which the car's gateway drops), a brief tap of the seat switch ends the move, the sitting position no longer drifts from trip to trip, and log lines from around a sleep are no longer lost.
Its stops passed on the car at visit 7 (2026-12-15).
**0.2.2** makes "Disabled with rear passengers" remember a rear-left belt heard buckled until the next switch-on after the car was off, so a passenger who unbuckles before the switch-off still blocks the exit.
**0.3.0** (app 0.3.0 needs it): easy exit recognizes the driver's seat switch from the car's own `0xB512 0x8017` signal, and a memory 1 press drops the remembered sitting position from the last return.
It also adds the passenger seat (`easyExit.passenger`, off by default).
**0.3.1** (app 0.3.0 works with it unchanged): both seats' switch signals (`0xB512 0x8017`, `0xB512 0x8015`) are decoded completely, each seat's switch acts on that seat only, and memory 2 drops the remembered sitting position like memory 1.
**0.3.2** (app 0.3.1 shows its new hint, app 0.3.0 works with it): the driver's seat no longer stays Out when its return event was missed: a switch-on after a head-unit sleep, a buckle or switch-on with the door open, a buckle heard through unknown belt values.
**0.3.3** (works with app 0.3.0 and 0.3.1): a driver-profile change cancels the driver's return (`0x100b 0x8004`, an optional subscription; saved state key `profile`).
**0.3.4** (app 0.3.2 shows its hint, apps 0.3.0 and 0.3.1 show "Out"): Out gets the detail `buckle again` when nothing new will return the seat.
**0.3.5** (comments only, no change in behaviour; works with the same apps as 0.3.4): code comments describe what each part does and point at the protocol doc.
**0.3.6** (works with apps 0.3.0 to 0.3.2): the driver's Out kept from before easy exit was off, or from before a service start, comes back only if the seat is still where the exit left it; a seat moved meanwhile (a driver-profile recall, the seat switch) is no longer returned.
**0.4.0** (works with apps 0.3.0 to 0.3.2, which set the driver's only): each seat has its own "Disabled with rear passengers" and "Return even if the seat was moved" (`easyExit.passenger.rearBlock`, `.returnIfMoved`); the passenger's start from the shared values once.
**0.4.1** (works with apps 0.3.0 to 0.4.0): a front backrest folded during either seat's exit, seen as the seat driving forward by itself, stops the exit as the seat switch does, whatever "Disabled with rear passengers" says, and the log names it as a fold.
**0.4.2** (works with apps 0.3.0 to 0.4.1): a return waits while the seat module moves that seat by itself after a backrest fold (its own positions `0xB512 0x800a` / `0x8007`, and the fold in the Check Control list `0xB51B 0x801c`, both optional), for at most 20 s; a fold heard during any move of that seat stops it; with one seat on, a move that ran out of time no longer sends its try again beside its last unanswered request.
**0.4.3** (works with apps 0.3.0 to 0.4.3): a sleep of the head unit is told by `/proc/uptime` against the monotonic clock, so a step of the wall clock (the car sets it by whole seconds, also with no sleep) no longer drops the readings: a switch-off in P after one exits again; the step is logged.
**0.4.4** (works with apps 0.3.0 to 0.4.3): the driver's seat also moves back when, for 1 s, the driver is unbuckled with the door open in P with the car on or a remote start active, once the car itself isn't moving the seat (a driver profile's position) and not with the backrest folded; buckling during that move brings the seat back, unbuckling forgets a return still waiting, and switching the car on during a remote start returns the seat.
**0.4.5** (works with apps 0.3.0 to 0.4.4, only 0.4.4 shows it): `rollerRemap.doubleSteps`, off by default: each roller click is two volume steps, and Low and Medium speed a fast turn up less.
**0.4.6** (works with apps 0.3.0 to 0.4.4): the driver's exit on unbuckling with the door open in P starts at once instead of after 1 s, and a seat position of exactly 32768 is taken as a position instead of failing the move.
**0.4.7** (works with apps 0.3.0 to 0.4.6, shown from 0.4.5 on): `rollerRemap.pressMutes`, off by default: a short press of the roller mutes and unmutes like the volume knob's, a long one does nothing, and turns while it is held are ignored; it needs the roller hook 0.2.0 (`rollerRemap.pressSupported`).
**0.4.8** (works with apps 0.3.0 to 0.4.6): easy exit moves the seat on a fresh install, and on an install updated from a version that kept it in shadow mode; shadow mode is off by default and stays a switch for development, set over the protocol (settings version 4).
**0.4.9** (works with apps 0.3.0 to 0.4.6): after the head unit slept, a driver profile number other than the last one before the sleep counts as a profile change: the exit on unbuckling waits while the car moves the seat to the new driver's place, or stops if it had already started, instead of moving against it.
