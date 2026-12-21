# thefrixfix-car-apps-dev

Small comfort automations for a BMW with the MGU head unit (iDrive 7, built for an M440i on firmware P18_23w44.2-1-3).
They install from the car's own app store, the [mgu-store](#installing), and you switch them on and off in an iDrive app.

## Apps

| App | What it does |
|---|---|
| [**Automations**](apps/automations/) | The iDrive app: a master switch, the steering-wheel roller as the volume knob, and **easy exit**, which moves the seats back when you switch the car off and returns them when you are back. |

## Tools

These run in the background on the head unit; the Store installs them for the app.

| Tool | What it does |
|---|---|
| [**Automations service**](tools/automations/) | The root service that keeps the settings and does the work for each feature. Installed with the app. |
| [**Automations: roller hook**](native/automations/) | Lets the steering-wheel roller step the volume and mute. Optional; needs a head-unit restart. |
| [Native helpers](native/automations/) | `roller-remap-helper` and `easy-exit-helper`: the service's two small programs that talk to the car. Part of the service. |

## Tested on the car

The roller as volume knob: car-tested by hand at visit 4, then installed from the Store and tested again at visit 5.
Easy exit for the driver's seat passed its parked motion test on the car with service 0.2.1 (visit 7).
The roller's option for two volume steps per click (service 0.4.5, app 0.4.4) is tested off the car only.
So is the roller's press as a mute (service 0.4.7, app 0.4.5, roller hook 0.2.0); the call it sends is car-tested.
What 0.2.2 to 0.4.4 add (the rear belt memory, the seat switch signals, the passenger's seat, the return after a missed event, a driver-profile change cancelling the return, the "buckle again" hint while Out, the out position check when easy exit comes back on, each seat's own rear block and return-if-moved, a backrest fold stopping the exit, a return waiting while the seat module moves the seat after a fold, a wall-clock step no longer taken for a sleep, the driver's exit on unbuckling with the door open in P) is tested off the car only.
So is 0.4.6 (that exit at once instead of after 1 s, and a seat position of exactly 32768 no longer failing a move).

## Installing

It needs a head unit that already has the mgu-store (IterioDev's Store app) and mgu-inputgate.

1. Store → Sources → **Add source**: `TheFrixFix/thefrixfix-car-apps-dev`, channel **Branch** `main`.
2. Install **Automations**; the Store adds the **Automations service** with it.
3. Optionally install **Automations: roller hook**, then Store → **Restart now**.
4. In the app, switch Automations on, then the features you want.
   Easy exit needs no hook and no restart, but Comfort's own easy exit (Seats app) must be off.

Removing: uninstall the three in the Store (the hook first), then restart the head unit.
The Store's removal leaves nothing behind.
What the Store installs for each part: [docs/automations-backend.md](docs/automations-backend.md), "Packaging".

## More

- [`docs/`](docs/): how each part works, the protocol between the app and the service, releasing.
- [`AGENTS.md`](AGENTS.md): working on the code: conventions, tests and CI.

## License

GPL-3.0-or-later ([`LICENSE`](LICENSE)), unless a file's SPDX header says otherwise.
Code adapted from robertnisipeanu/idrive-apps (GPL-3.0-or-later) keeps its copyright line and says where it came from.
Third-party files keep their own licenses: the vsomeip interface headers in `native/automations/third_party/vsomeip/` are MPL-2.0.
