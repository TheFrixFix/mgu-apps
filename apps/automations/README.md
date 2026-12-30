# Automations app

An iDrive app for the car's screen: one place to switch the car's small automations on and off.
It shows native BMW menus and does no work itself; the [Automations service](../../tools/automations/) does.

![The app's main page: Automations on, Driver seat, Passenger seat and Steering wheel](docs/preview.png) Rendered from the app's UI description, not a photo of the car.

- **Automations on:** the master switch, which stops every automation at once without uninstalling anything.
- **Driver seat** and **Passenger seat** (a page each), with **Easy exit**: the driver's seat moves back when the car is switched off, or when the driver unbuckles and opens the door in P, and returns when the driver is back; the passenger's seat can do the same, following the passenger's belt.
  Each seat has its own settings: its exit position (Fixed or Automatic), "Not with rear passengers" to keep it where it is when someone sits behind it, and "Return even if moved".
- **Steering wheel** (its own page): let the roller act as the volume knob, choose its steps on the **Roller steps** page (1 step with optional acceleration, 2 steps, Button-like or 1.5 steps), and its press mute and unmute.

The Store installs it as **Automations** (`luca_automations`) and builds it on the head unit.

## Build and test

**Test:** `node scripts/test-all.js --only app` from the repo root (the bench test, on Node 8.16.2 in Docker).

```sh
node tools/build.js                                  # dist/luca_automations@0.5.0.src.tgz
node tools/build.js --sdk <donor.tgz>                # also the OAP tgz (donor from the unit)
node tools/build.js --layout full                    # the full-width pages instead of the half-width ones
node tools/layout.js --write                         # after a change to ui/half/: the shipped description in package/
```

**More:** each file, what every row shows for every service state, the start on the car and its log are in [docs/automations-app.md](../../docs/automations-app.md).

**Changes:** what each version changed is in [changelogs/automations.md](../../changelogs/automations.md).
