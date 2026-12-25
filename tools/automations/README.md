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

**Changes:** what each version changed is in [changelogs/automations.md](../../changelogs/automations.md).
