# SPDX-License-Identifier: GPL-3.0-or-later
# Roller remap, first car test: the helper run by hand for a fixed time, with the roller (0xB505) and the
# AudioManager (0xB020) watched throughout and for a while after the helper stops. Streamed, writes nothing:
#
#   hu 'sh -s 180 90' < mgu-apps/tools/automations/visit/roller-test.sh \
#       | node car-probes/decode-audio.js --stamp --marks > temp/visit4/roller-test.tsv
#
#   $1  seconds with the helper running (default 180)    $2  seconds after it stops (default 90); each at most 600
#   $3  the helper's step mode: 1 (default), 1-low, 1-medium, 2, 2-accel, button-250, button-400,
#       button-600 or 1.5 (native/automations/src/accel.h), e.g. hu 'sh -s 120 30 button-400' < …
#
# Needs the hand install (install.js) and a head-unit restart since, so the HMI has the hook. Without the hook the
# helper still runs and the roller stays stock (the line "hook NOT in the HMI" says so).
# Everything ends by itself: the helper at $1 s, both subscriptions at $1 + $2 s, even if the SSH link drops (no
# terminal: the shell gets no SIGHUP, and SIGPIPE is ignored once the children run, so a dead link can't stop it
# before it has killed them). The helper's /run/roller-remap/ goes with it (its socket the helper removes itself).
# Prompts go to stderr (the Mac's terminal), data to stdout (the file).
# The helper sets its own core-file limit to 1 byte, so a crash of it can't make the crash handler restart the unit.
# Bench only: AUTOMATIONS_VISIT_ROOT (fake root), ROLLER_TEST_HELPER (a stand-in for the x86 binary).
# The whole script is one function, read to the end before anything runs: a shell reading its script from stdin
# (sh -s) can otherwise lose its place when a child touches the same stdin.
main() {
  R=${AUTOMATIONS_VISIT_ROOT:-}
  H=$R/var/opt/iteriodev-comfort/current/hmictl
  HELPER=${ROLLER_TEST_HELPER:-$R/var/opt/automations/current/roller-remap-helper}
  A=${1:-180}; B=${2:-90}; C=${3:-1}
  case "$A$B" in ''|*[!0-9]*) echo "# roller-test: the two times must be whole seconds"; exit 2;; esac
  case "$C" in 1|1-low|1-medium|2|2-accel|button-250|button-400|button-600|1.5) ;; *) echo "# roller-test: step mode must be one of 1, 1-low, 1-medium, 2, 2-accel, button-250, button-400, button-600, 1.5"; exit 2;; esac
  if [ "$A" -gt 600 ] || [ "$B" -gt 600 ]; then echo "# roller-test: at most 600 s each"; exit 2; fi
  [ -x "$HELPER" ] || { echo "# roller-test: no $HELPER (install first)"; exit 1; }
  [ -x "$H" ] || { echo "# roller-test: no $H (Comfort's hmictl)"; exit 1; }
  p=; for d in "$R"/proc/[0-9]*; do [ "$(cat "$d/comm" 2>/dev/null)" = HmiMain3D ] && { p=${d##*/}; break; }; done
  uid=; [ -n "$p" ] && uid=$(awk '/^Uid:/ {print $2}' "$R/proc/$p/status" 2>/dev/null)
  hook=no; [ -n "$p" ] && grep -q libroller-remap-hook.so "$R/proc/$p/maps" 2>/dev/null && hook=yes
  ig=no; [ -n "$p" ] && grep -q mgu-inputgate.so "$R/proc/$p/maps" 2>/dev/null && ig=yes
  echo "# roller-test $(date -u +%Y-%m-%dT%H:%M:%SZ): helper ${A} s (steps $C), then ${B} s stock; HmiMain3D pid ${p:-none} uid ${uid:-?}; hook in the HMI: $hook; mgu-inputgate.so: $ig; boot $(cat "$R/proc/sys/kernel/random/boot_id" 2>/dev/null)"
  [ "$hook" = yes ] || echo "# hook NOT in the HMI: the roller stays stock whatever the helper does" >&2

  had_run=no; [ -d "$R/run/roller-remap" ] && had_run=yes   # the helper makes it; removed again below if it is ours
  "$H" sub 0xb505 1 1 1 0x8007 0x8008 < /dev/null & s1=$!
  "$H" sub 0xb020 1 1 1 0x800f 0x8010 0x800b < /dev/null & s2=$!
  "$HELPER" --verbose --steps "$C" ${uid:+--uid $uid} < /dev/null 2>&1 & h=$!
  trap '' PIPE
  echo "== helper running (${A} s): turn the roller 3 clicks up slowly, 3 down, then a fast spin; open a cluster list and turn (issue 08). Enter on the Mac = mark" >&2
  sleep "$A"
  kill "$h" 2>/dev/null; wait "$h"; rc=$?
  [ $had_run = no ] && rmdir "$R/run/roller-remap" 2>/dev/null
  echo "# helper stopped (exit $rc); /run/roller-remap: $([ -e "$R/run/roller-remap" ] && echo LEFT || echo gone)" 2>/dev/null
  echo "== helper stopped (${B} s): the roller should scroll lists as stock again and leave the volume alone; turn it to check" >&2
  sleep "$B"
  kill "$s1" "$s2" 2>/dev/null; wait "$s1"; wait "$s2"
  echo "# roller-test end" 2>/dev/null
  echo "== roller test ended" >&2
  return 0
}
main "$@"
