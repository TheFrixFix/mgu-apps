# Automations UI prototypes (throwaway)

Open: `open index.html` (or either file directly). No build, no network.

Keys (iDrive controller): Up/Down or mouse wheel = turn, Enter = press, Backspace / Esc / Left = back. Clicking rows works too.
Settings persist in localStorage; "reset settings" under the frame restores defaults. Options and default rules are a plain JS object at the top of each file (`// DATA`).

The grey panel on the right is a browser-only test aid: set outside temp, roof, car on, remote start, minutes since start, door, moving, seat occupied, and read "What would happen now".

- `a-by-feature.html`: feature pages with fixed settings (thresholds, level per seat, roof-closed-only, remote-start-only, switch-off timer; easy exit per seat, column, return triggers, return target last position / memory slot, save exit pose; roller volume). Tests: are fixed settings enough?
- `b-rules.html`: a list of "When X → Y" rules, on/off, Add rule wizard (trigger → value → action → seat → level), edit per field, delete. Easy exit is a dedicated built-in section (not rules), roller a plain checkbox. Overlapping rules: the later rule wins, shown in the panel. Tests: is rule flexibility worth the extra steps on a controller?

Stays within native RHMI list widgets: lists, checkboxes, choosers, sub-pages.

- `c-combined.html`: master switch "Automations on" first (off: everything greyed but kept, edits flash "Automations are off", summary says nothing happens; panel has "Hook loaded" + "Restart head unit", status row shows when the hook state lags the master). A's feature submenus, each holding B-style rules (Climate: seat heating/ventilation rules; Steering wheel: roller + wheel heating rules). A rule's page has one row per field plus extra conditions (roof closed only, remote start only, switch off after). Easy exit: exit position Fixed (save current position) or Automatic (seat back a little / medium / fully, column up and in), and "Disabled with rear passengers" (rear belt switches; panel has rear left/right belted). Test hook: append `#keys=D,E,D,E&sim=door,rl` (D down, U up, E enter, B back) to drive it from a URL.
