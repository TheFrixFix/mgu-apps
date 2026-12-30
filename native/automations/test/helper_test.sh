#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# helper_test: the helper against a fake AudioManager, all on the car's libvsomeip3 (in the build container).
# Usage (from native/automations/, via `make test`): test/helper_test.sh BUILD_DIR
set -u
B=${1:-build}
T=$(mktemp -d /tmp/rr-helper.XXXXXX)
SOCK=$T/run/roller.sock
export LD_LIBRARY_PATH=$B/link
export VSOMEIP_CONFIGURATION=test/vsomeip-test.json
fail=0
ok()   { echo "ok   $1"; }
bad()  { echo "FAIL $1"; fail=$((fail+1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
# waits up to 10 s for a line matching $2 in file $1
wait_for() { i=0; while ! grep -q "$2" "$1" 2>/dev/null; do i=$((i+1)); [ $i -gt 100 ] && return 1; sleep 0.1; done; }
steps() { grep -c '^volumeStep' "$T/am.log" 2>/dev/null || true; }
send() { $B/send_dgram "$SOCK" "$@"; }
press() { $B/send_dgram "$SOCK.press" "$@"; }
# the mute calls the AudioManager got, in order: "muted 1,unmuted 1,"
mutes() { grep -E '^(un)?muted|^property' "$T/am.log" 2>/dev/null | tr '\n' ,; }

cleanup() { exec 3>&- 2>/dev/null; kill $HELPER $AM $ROUTER 2>/dev/null; wait 2>/dev/null; rm -rf "$T"; }
HELPER=; AM=; ROUTER=
# the step values of the last $1 volumeStep requests, comma-separated
last_steps() { grep '^volumeStep' "$T/am.log" | tail -n "$1" | awk '{print $3}' | tr '\n' , ; }
stop_helper() { kill -TERM $HELPER 2>/dev/null; wait $HELPER 2>/dev/null; HELPER=; }
trap cleanup EXIT

check "helper's loader is the unit's /lib/ld-linux-x86-64.so.2" \
  "readelf -l $B/roller-remap-helper | grep -q 'interpreter: /lib/ld-linux-x86-64.so.2'"
check "hook needs no vsomeip or CommonAPI library" \
  "! readelf -d $B/libroller-remap-hook.so | grep NEEDED | grep -q -i -E 'vsomeip|commonapi'"

$B/fake_audiomanager --router > "$T/router.log" 2>&1 & ROUTER=$!
wait_for "$T/router.log" "router up" || bad "router started"
sleep 1
$B/fake_audiomanager > "$T/am.log" 2>"$T/am.err" & AM=$!
wait_for "$T/am.log" "audiomanager up" || bad "fake AudioManager started"
$B/roller-remap-helper --socket "$SOCK" --verbose 2> "$T/helper.log" & HELPER=$!
check "helper sees CommandControl available" "wait_for '$T/helper.log' 'CommandControl available'"
check "step mode 1-low by default (logged at start)" "grep -q 'steps 1-low' $T/helper.log"
check "core-file limit 1 byte, soft and hard (no core dump for the crash handler)" \
  "grep -E '^Max core file size +1 +1 +bytes' /proc/$HELPER/limits >/dev/null"
check "socket owned by uid 5000 (the HMI), mode 600" "[ \"\$(stat -c '%u %a' $SOCK)\" = '5000 600' ]"

send 52 07 80; send 52 07 7f; send 52 07 7e; send 52 07 7f; send 52 07 84; send 52 07 79
send 52 07 7f; send 52 08 01; send 52 08 00; send 52 07; send 41 07 80
sleep 1
check "six turns give +1, -1, +5, -6 (idle, press and bad datagrams ignored)" \
  "[ \"\$(grep '^volumeStep' $T/am.log | tr '\n' ,)\" = 'volumeStep 1 1,volumeStep 1 -1,volumeStep 1 5,volumeStep 1 -6,' ]"
check "every reply E_OK" "[ \$(grep -c 'volumeStep E_OK' $T/helper.log) -eq 4 ]"
check "no failure logged" "! grep -q failed $T/helper.log"
n=$(steps); send 52 07 ff , 52 07 00 , 52 07 8a; sleep 1
check "0xff, 0x00 and 0x8a (+128, -127, +11 clicks): no step" "[ \$(steps) -eq $n ]"
check "  ...logged as ignored with the raw value, once a second at most" \
  "grep -q 'turn ignored: value 0xff (+128 click(s))' $T/helper.log && ! grep -q 'value 0x00' $T/helper.log"
send 52 07 89; sleep 0.5
check "  ...while 0x89 (+10 clicks) still steps" "[ \"\$(last_steps 1)\" = '10,' ]"

# AudioManager goes away and comes back
kill $AM; wait $AM 2>/dev/null; AM=
check "helper sees CommandControl go" "wait_for '$T/helper.log' 'CommandControl not available'"
send 52 07 80; sleep 0.5
check "a turn meanwhile is dropped and logged" "grep -q 'click(s) dropped' $T/helper.log"
$B/fake_audiomanager >> "$T/am.log" 2>>"$T/am.err" & AM=$!
i=0; while [ "$(grep -c 'CommandControl available' "$T/helper.log")" -lt 2 ] && [ $i -lt 100 ]; do i=$((i+1)); sleep 0.1; done
n=$(steps); send 52 07 80; sleep 1
check "after it is back, turns step again" "[ \$(steps) -eq \$((n+1)) ]"

# the guard burst below needs exact clicks (1 step each), so restart in the flat mode
stop_helper
: > "$T/helper.log"
$B/roller-remap-helper --socket "$SOCK" --verbose --steps 1 2> "$T/helper.log" & HELPER=$!
check "--steps 1: logged at start" "wait_for '$T/helper.log' 'steps 1$'"
wait_for "$T/helper.log" 'CommandControl available'

# a burst: 40 quick datagrams down (never limited), none lost; up, the guard lets 12 clicks through
n=$(steps); k=0; while [ $k -lt 20 ]; do send 52 07 7e; send 52 07 7f; k=$((k+1)); done; sleep 1
check "a burst of 20 clicks down gives 20 steps" "[ \$(steps) -eq \$((n+20)) ]"
: > "$T/helper.log"
burst=52; k=1; while [ $k -lt 20 ]; do burst="$burst 07 80 , 52"; k=$((k+1)); done
n=$(steps); send $burst 07 80; sleep 1  # one process: 20 datagrams within milliseconds
check "a burst of 20 clicks up at once gives 12 steps" "[ \$(steps) -eq \$((n+12)) ]"
check "  ...logged as limited" "grep -q 'turn limited: +1 click(s) passed as +0' $T/helper.log"

kill -TERM $HELPER; i=0; while kill -0 $HELPER 2>/dev/null && [ $i -lt 50 ]; do i=$((i+1)); sleep 0.1; done
check "SIGTERM stops the helper within 5 s" "! kill -0 $HELPER 2>/dev/null"
wait $HELPER; rc=$?; HELPER=
check "  ...with exit code 0" "[ $rc -eq 0 ]"
check "  ...and removes its socket" "[ ! -e $SOCK ]"

# started before the AudioManager: waits for it
kill $AM; wait $AM 2>/dev/null; AM=
: > "$T/helper.log"
$B/roller-remap-helper --socket "$SOCK" --verbose 2> "$T/helper.log" & HELPER=$!
sleep 1
$B/fake_audiomanager >> "$T/am.log" 2>>"$T/am.err" & AM=$!
check "helper started first finds the AudioManager when it comes" "wait_for '$T/helper.log' 'CommandControl available'"
n=$(steps); send 52 07 7e; sleep 1
check "  ...and steps" "[ \$(steps) -eq \$((n+1)) ] && tail -1 $T/am.log | grep -q 'volumeStep 1 -1'"

# step modes: --steps on the command line, then live over stdin (--control-stdin)
stop_helper
mkfifo "$T/ctl"
: > "$T/helper.log"
$B/roller-remap-helper --socket "$SOCK" --verbose --steps 1-medium --control-stdin < "$T/ctl" 2> "$T/helper.log" & HELPER=$!
exec 3> "$T/ctl"
check "--steps 1-medium: logged at start" "wait_for '$T/helper.log' 'steps 1-medium'"
wait_for "$T/helper.log" 'CommandControl available'
n=$(steps); send 52 07 80 , 52 07 7f , 52 07 80 , 52 07 7f , 52 07 80; sleep 1
check "1-medium, three clicks back to back: steps 1, 2, 2" "[ \$(steps) -eq \$((n+3)) ] && [ \"\$(last_steps 3)\" = '1,2,2,' ]"
check "  ...and logged with the step mode" \
  "grep -q 'volumeStep(1, +2) sent (+1 click(s), steps 1-medium)' $T/helper.log"
n=$(steps); send 52 07 80; sleep 0.5; send 52 07 80; sleep 1
check "1-medium, two clicks 500 ms apart: 1 step each" "[ \$(steps) -eq \$((n+2)) ] && [ \"\$(last_steps 2)\" = '1,1,' ]"
n=$(steps); send 52 07 7e , 52 07 7f , 52 07 7e , 52 07 80 , 52 07 7f , 52 07 80; sleep 1
check "1-medium, reversal resets: -1, -2, +1, +2" "[ \"\$(last_steps 4)\" = '-1,-2,1,2,' ]"
echo "steps 1" >&3
check "live 'steps 1' over stdin: logged" "wait_for '$T/helper.log' 'steps 1$'"
sleep 0.4; n=$(steps); send 52 07 80 , 52 07 7f , 52 07 80 , 52 07 7f , 52 07 80; sleep 1
check "  ...then three clicks back to back: 1, 1, 1 (exactly the clicks)" "[ \"\$(last_steps 3)\" = '1,1,1,' ]"
echo "accel low" >&3; echo "steps foo" >&3
check "an old 'accel low' and a bad 'steps foo' are logged and ignored" \
  "wait_for '$T/helper.log' 'ignored command: accel low' && wait_for '$T/helper.log' 'ignored command: steps foo'"
echo "steps 1.5" >&3
check "live 'steps 1.5': logged" "wait_for '$T/helper.log' 'steps 1.5$'"
sleep 0.4; send 52 07 80 , 52 07 7f , 52 07 80 , 52 07 7f , 52 07 81; sleep 1
check "1.5: clicks give 1, 2 and then 2 clicks 3 steps: 1, 2, 3" "[ \"\$(last_steps 3)\" = '1,2,3,' ]"
exec 3>&-
sleep 0.4; n=$(steps); send 52 07 80; sleep 1
check "stdin closed (EOF): the helper keeps stepping, next 1.5 click is 1 after a pause" \
  "kill -0 $HELPER && [ \$(steps) -eq \$((n+1)) ] && [ \"\$(last_steps 1)\" = '1,' ]"
stop_helper
: > "$T/helper.log"
$B/roller-remap-helper --socket "$SOCK" --verbose --steps 1.5 2> "$T/helper.log" & HELPER=$!
check "--steps 1.5: logged at start" "wait_for '$T/helper.log' 'steps 1.5$'"
wait_for "$T/helper.log" 'CommandControl available'
send 52 07 80 , 52 07 7f , 52 07 80 , 52 07 7f , 52 07 81; sleep 1
check "  ...and 1, 1 and 2 clicks give 1, 2, 3 steps" "[ \"\$(last_steps 3)\" = '1,2,3,' ]"
stop_helper
: > "$T/helper.log"
$B/roller-remap-helper --socket "$SOCK" --verbose --steps 2 2> "$T/helper.log" & HELPER=$!
check "--steps 2: logged at start" "wait_for '$T/helper.log' 'steps 2$'"
wait_for "$T/helper.log" 'CommandControl available'
send 52 07 80 , 52 07 7f , 52 07 80 , 52 07 7f , 52 07 81; sleep 1
check "--steps 2: 1, 1 and 2 clicks give 2, 2, 4 steps" "[ \"\$(last_steps 3)\" = '2,2,4,' ]"
stop_helper
: > "$T/helper.log"
$B/roller-remap-helper --socket "$SOCK" --verbose --steps button-400 2> "$T/helper.log" & HELPER=$!
check "--steps button-400: logged at start" "wait_for '$T/helper.log' 'steps button-400$'"
wait_for "$T/helper.log" 'CommandControl available'
send 52 07 80 , 52 07 80; sleep 1
check "button-400: a first click is 1 step, a quick second 2: 1, 2" "[ \"\$(last_steps 2)\" = '1,2,' ]"
send 52 07 80 , 52 07 82 , 52 07 7e; sleep 1
check "button-400: after a pause 1, a 3-click notification 6, a reversal -1: 1, 6, -1" \
  "[ \"\$(last_steps 3)\" = '1,6,-1,' ]"
stop_helper

# the press as a mute: off by default, live over stdin, then --mute at the start
restart_am() {
  if [ -n "$AM" ]; then kill $AM; wait $AM 2>/dev/null; fi
  : > "$T/am.log"
  $B/fake_audiomanager "$@" > "$T/am.log" 2>>"$T/am.err" & AM=$!
  wait_for "$T/am.log" "audiomanager up"
}
restart_am
exec 3<> "$T/ctl"
: > "$T/helper.log"
$B/roller-remap-helper --socket "$SOCK" --verbose --control-stdin < "$T/ctl" 2> "$T/helper.log" & HELPER=$!
wait_for "$T/helper.log" 'CommandControl available'
check "mute off by default: logged, no press socket" "grep -q 'press mutes off' $T/helper.log && [ ! -e $SOCK.press ]"
echo "mute on" >&3
check "live 'mute on': logged, the press socket is there" "wait_for '$T/helper.log' 'press mutes on' && [ -S $SOCK.press ]"
check "  ...owned by uid 5000 (the HMI), mode 600" "[ \"\$(stat -c '%u %a' $SOCK.press)\" = '5000 600' ]"
press 52 08 00; sleep 0.5
check "a 00 with no 01 before it: no call" "[ -z \"\$(mutes)\" ]"
press 52 08 01; sleep 0.2
check "no call before the release" "[ -z \"\$(mutes)\" ]"
press 52 08 00; sleep 0.5
check "a short press: one mute call on sink 1" "[ \"\$(mutes)\" = 'muted 1,' ]"
check "  ...answered E_OK" "grep -q 'mute toggle E_OK' $T/helper.log"
press 52 08 01; sleep 0.2; press 52 08 00; sleep 0.5
check "the next press unmutes" "[ \"\$(mutes)\" = 'muted 1,unmuted 1,' ]"
press 52 08 01; sleep 1; press 52 08 00; sleep 0.5
check "a long press (1 s): no call" "[ \"\$(mutes)\" = 'muted 1,unmuted 1,' ]"
n=$(steps); press 52 08 01; sleep 0.1; send 52 07 80 , 52 07 7f , 52 07 7e; sleep 0.1; press 52 08 00; sleep 0.5
check "turns while held: no step, and the press still mutes" \
  "[ \$(steps) -eq $n ] && [ \"\$(mutes)\" = 'muted 1,unmuted 1,muted 1,' ]"
send 52 07 80; sleep 0.5
check "  ...after the release turns step again" "[ \$(steps) -eq $((n+1)) ]"
press 52 08 01; sleep 0.2; send 52 07 80; sleep 5.2; send 52 07 80; sleep 0.5
check "a lost release: turns step again after 5 s" "[ \$(steps) -eq $((n+2)) ]"
press 52 08 01; sleep 0.2; press 52 08 00; sleep 0.5
check "  ...and the next press is one call" "[ \"\$(mutes)\" = 'muted 1,unmuted 1,muted 1,unmuted 1,' ]"
press 52 08 01; sleep 0.1; echo "mute off" >&3; echo "mute maybe" >&3
check "live 'mute off': logged, the press socket is gone; a bad value is ignored" \
  "wait_for '$T/helper.log' 'ignored command: mute maybe' && [ ! -e $SOCK.press ] && tail -2 $T/helper.log | grep -q 'press mutes off'"
send 52 07 80; sleep 0.5
check "  ...and the press open meanwhile no longer holds the turns" "[ \$(steps) -eq $((n+3)) ]"
echo "mute on" >&3; sleep 0.5; press 52 08 00; sleep 0.5
check "on again: the 00 of a press from before is no press" "[ \"\$(mutes)\" = 'muted 1,unmuted 1,muted 1,unmuted 1,' ]"
kill $AM; wait $AM 2>/dev/null; AM=; sleep 0.5
wait_for "$T/helper.log" 'CommandControl not available'
press 52 08 01; sleep 0.1; press 52 08 00; sleep 0.5
check "no AudioManager: the press is dropped and logged" "grep -q 'press dropped' $T/helper.log"
restart_am; sleep 2
check "  ...and not sent when it is back" "[ -z \"\$(mutes)\" ]"
exec 3>&-
stop_helper
check "SIGTERM removes the press socket too" "[ ! -e $SOCK.press ] && [ ! -e $SOCK ]"

# no answer to the call: it may have been carried out, so it is never sent again
restart_am --mute-silent
: > "$T/helper.log"
$B/roller-remap-helper --socket "$SOCK" --verbose --mute 2> "$T/helper.log" & HELPER=$!
check "--mute: logged at start" "wait_for '$T/helper.log' 'press mutes on'"
wait_for "$T/helper.log" 'CommandControl available'
press 52 08 01; sleep 0.2; press 52 08 00; sleep 7
check "no answer: still one call after 7 s" "[ \"\$(mutes)\" = 'muted 1,' ] && ! grep -q 'mute toggle E_OK' $T/helper.log"
stop_helper
restart_am

# without --control-stdin stdin is never read (a hand run streamed over SSH must not eat its script)
: > "$T/helper.log"
printf 'steps 1\n' | { $B/roller-remap-helper --socket "$SOCK" --verbose 2> "$T/helper.log" & echo $! > "$T/pid"; wait; } &
wait_for "$T/helper.log" 'CommandControl available'; HELPER=$(cat "$T/pid"); sleep 0.5
check "without --control-stdin a command on stdin changes nothing" "! grep -q 'steps 1\$' $T/helper.log && grep -q 'steps 1-low' $T/helper.log"
stop_helper
$B/roller-remap-helper --socket "$SOCK" --steps max 2>/dev/null; rc=$?
check "an unknown --steps mode: usage, exit 2" "[ $rc -eq 2 ]"

if [ $fail -ne 0 ]; then echo "--- helper.log"; cat "$T/helper.log"; echo "--- am.log"; cat "$T/am.log" "$T/am.err"; fi
echo "$( [ $fail -eq 0 ] && echo PASSED || echo FAILED ): $fail failure(s)"
exit $fail
