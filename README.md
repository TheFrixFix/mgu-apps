# mgu-apps

Small comfort automations for a BMW with the MGU head unit (iDrive 7, built for an M440i on firmware P18_23w44.2-1-3).
They install from the [mgu-store](#installing), an app store for the head unit, and you switch them on and off in an iDrive app.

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

## Not yet tested on the car

Every behaviour has passed its tests off the car; what hasn't been seen working on the car yet is listed in [docs/not-yet-tested.md](docs/not-yet-tested.md).

## Installing

It needs an iDrive 7 head unit with robertnisipeanu's [mgu-store](https://github.com/robertnisipeanu/mgu-store) installed; its README says how to set it up.

1. Store → **Sources** → **Add source**: `TheFrixFix/mgu-apps`, with no channel (or **Branch** `main`) for the stable builds.
   For test builds, which haven't been seen working on a car yet, pick **Branch** `next` instead.
   Going back from `next` to stable takes effect once stable catches up, since the Store won't step a part down.
2. Install **Automations**; the Store adds the **Automations service** with it.
3. Optionally install **Automations: roller hook**, then Store → **Restart now**: the hook loads into the HMI at the next head-unit start.
4. In the app, switch Automations on, then the features you want.
   Easy exit needs no hook and no restart, but the easy exit of IterioDev's Comfort (its Seats app) must be off.

Removing: remove the hook first, then the app, then the service (the Store won't remove a part another one still needs), then restart the head unit.
The Store's removal leaves nothing behind.
What the Store installs for each part: [docs/automations-backend.md](docs/automations-backend.md), "Packaging".

## More

- [`CHANGELOG.md`](CHANGELOG.md): what changed in each version, one changelog per product.
- [`docs/`](docs/): how each part works, the protocol between the app and the service, releasing.
- [`AGENTS.md`](AGENTS.md): working on the code: conventions, tests and CI.
  Pull requests go to `next`; `main` is stable and moves only by a promotion ([`docs/releasing.md`](docs/releasing.md)).

## License

GPL-3.0-or-later ([`LICENSE`](LICENSE)), unless a file's SPDX header says otherwise.
Code adapted from robertnisipeanu/idrive-apps (GPL-3.0-or-later) keeps its copyright line and says where it came from.
Third-party files keep their own licenses: the vsomeip interface headers in `native/automations/third_party/vsomeip/` are MPL-2.0.
