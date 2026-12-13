# thefrixfix-car-apps-dev

My own apps and tools for the car (BMW M440i, MGU head unit, iDrive 7, firmware P18_23w44.2-1-3). Will become its own git repo; for now it lives inside the research workspace (`../`, which ignores this folder).

| Path | What |
|---|---|
| `apps/automations/` | **Automations**, the iDrive app: native BMW menus (like Maps on cluster). A master switch, and the steering-wheel roller as the volume knob with its volume acceleration (Off / Low / Medium / High) |
| `tools/automations/` | the Automations backend: a root service that keeps the settings and runs the features |
| `tools/automations/visit/` | the hand install and uninstall for the first car test of the roller remap, and the two scripts run by hand at that visit |
| `native/roller-remap/` | the roller remap: an HMI preload (`libroller-remap-hook.so`) and the volume helper (`roller-remap-helper`) |
| `docs/automations-protocol.md` | the contract between the app and the backend |

Research, car facts and the issue trackers stay in the workspace: `../car-docs/`, `../research/`, `../.scratch/steering-roller-remap/`.

Nothing here has been installed on the car.

## License

GPL-3.0-or-later ([`LICENSE`](LICENSE)), unless a file's SPDX header says otherwise. Code adapted from robertnisipeanu/idrive-apps (GPL-3.0-or-later) keeps its copyright line and says where it came from. Third-party files keep their own licenses: the vsomeip interface headers in `native/roller-remap/third_party/vsomeip/` are MPL-2.0.
