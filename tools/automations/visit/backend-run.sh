# SPDX-License-Identifier: GPL-3.0-or-later
# Automations backend run by hand for a fixed time (optional part of the first car test): the real automations.js
# on the car's Node runs the helper as the service would, and the master switch is tried once. Streamed:
#
#   hu 'sh -s 240' < thefrixfix-car-apps-dev/tools/automations/visit/backend-run.sh > temp/visit4/backend.log
#
#   $1  total seconds (default 240, 20 to 600), in four equal steps:
#       1. rollerRemap on: the roller steps the volume       2. master off: helper stopped, flag file written,
#       3. master on again: flag gone, helper back            4. rollerRemap off: helper stopped (stock roller)
# Then the backend gets SIGTERM, and the runtime folders it and the helper made in /run are removed if empty.
# It writes /var/opt/automations/settings.json (and the flag file in step 2, removed in step 3): the uninstall
# removes them with the rest of /var/opt/automations. Prompts go to stderr (the Mac's terminal), the log to stdout.
# Ends by itself even if the SSH link drops (no SIGHUP without a terminal; SIGPIPE ignored once node runs).
# Bench only: AUTOMATIONS_VISIT_ROOT (fake root), ROLLER_TEST_HELPER (stand-in helper).
# The whole script is one function, read to the end before anything runs: a shell reading its script from stdin
# (sh -s) can otherwise lose its place when a child touches the same stdin.
main() {
  R=${AUTOMATIONS_VISIT_ROOT:-}
  D=$R/var/opt/automations
  T=${1:-240}
  case "$T" in ''|*[!0-9]*) echo "# backend-run: seconds must be a whole number"; exit 2;; esac
  if [ "$T" -lt 20 ] || [ "$T" -gt 600 ]; then echo "# backend-run: 20 to 600 s"; exit 2; fi
  [ -f "$D/current/automations.js" ] || { echo "# backend-run: no $D/current/automations.js (install first)"; exit 1; }
  S=$((T / 4))
  export AUTOMATIONS_SETTINGS=$D/settings.json AUTOMATIONS_HOOK_FLAG=$D/hook-disabled AUTOMATIONS_PROC=$R/proc \
    AUTOMATIONS_SOCKET=$R/run/automations/ctl.sock
  [ -n "${ROLLER_TEST_HELPER:-}" ] && export AUTOMATIONS_HELPER=$ROLLER_TEST_HELPER AUTOMATIONS_HELPER_SOCKET=$R/run/roller-remap/roller.sock
  had_run_a=no; [ -d "$R/run/automations" ] && had_run_a=yes
  had_run_r=no; [ -d "$R/run/roller-remap" ] && had_run_r=yes
  echo "# backend-run $(date -u +%Y-%m-%dT%H:%M:%SZ): ${T} s in 4 steps of ${S} s; boot $(cat "$R/proc/sys/kernel/random/boot_id" 2>/dev/null)"
  node "$D/current/automations.js" < /dev/null 2>&1 & b=$!
  trap '' PIPE
  # one command to the backend's socket, then 1.5 s of its replies and state lines
  ctl() {
    node -e '
      var a = process.argv.slice(1), net = require("net"), c = net.connect(process.env.AUTOMATIONS_SOCKET);
      c.on("connect", function () { c.write(JSON.stringify(a[0] === "get" ? { cmd: "get", id: 1 } : { cmd: "set", id: 1, feature: a[1], enabled: a[2] === "true" }) + "\n"); });
      c.on("data", function (d) { String(d).split("\n").forEach(function (l) { if (l) console.log("ctl " + a.join(" ") + ": " + l); }); });
      c.on("error", function (e) { console.log("ctl " + a.join(" ") + ": error " + e.message); });
      setTimeout(function () { c.end(); }, 1500);' "$@" 2>/dev/null
  }
  sleep 3
  ctl get
  ctl set rollerRemap true
  echo "== 1/4 (${S} s) rollerRemap on: the roller should step the volume" >&2
  sleep "$S"
  ctl set master false
  echo "flag after master off: $(ls "$D/hook-disabled" 2>/dev/null || echo none)" 2>/dev/null
  echo "== 2/4 (${S} s) master off: the roller should be stock (scrolls, no volume)" >&2
  sleep "$S"
  ctl set master true
  echo "flag after master on: $(ls "$D/hook-disabled" 2>/dev/null || echo none)" 2>/dev/null
  echo "== 3/4 (${S} s) master on: the roller should step the volume again" >&2
  sleep "$S"
  ctl set rollerRemap false
  echo "== 4/4 (${S} s) rollerRemap off: the roller should be stock" >&2
  sleep "$S"
  kill "$b" 2>/dev/null; wait "$b"; rc=$?
  echo "# backend stopped (exit $rc)" 2>/dev/null
  [ $had_run_a = no ] && rmdir "$R/run/automations" 2>/dev/null
  [ $had_run_r = no ] && rmdir "$R/run/roller-remap" 2>/dev/null
  left=$(ls -d "$R/run/automations" "$R/run/roller-remap" 2>/dev/null | tr '\n' ' ')
  echo "# backend-run end; left in /run: ${left:-nothing}" 2>/dev/null
  echo "== backend run ended" >&2
  return 0
}
main "$@"
