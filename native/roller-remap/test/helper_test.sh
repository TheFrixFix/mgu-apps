#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# helper_test: the helper against a fake AudioManager, all on the car's libvsomeip3 (in the build container).
# Usage (from roller-remap/, via `make test`): test/helper_test.sh BUILD_DIR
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

cleanup() { kill $HELPER $AM $ROUTER 2>/dev/null; wait 2>/dev/null; rm -rf "$T"; }
HELPER=; AM=; ROUTER=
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

# AudioManager goes away and comes back
kill $AM; wait $AM 2>/dev/null; AM=
check "helper sees CommandControl go" "wait_for '$T/helper.log' 'CommandControl not available'"
send 52 07 80; sleep 0.5
check "a turn meanwhile is dropped and logged" "grep -q 'click(s) dropped' $T/helper.log"
$B/fake_audiomanager >> "$T/am.log" 2>>"$T/am.err" & AM=$!
i=0; while [ "$(grep -c 'CommandControl available' "$T/helper.log")" -lt 2 ] && [ $i -lt 100 ]; do i=$((i+1)); sleep 0.1; done
n=$(steps); send 52 07 80; sleep 1
check "after it is back, turns step again" "[ \$(steps) -eq \$((n+1)) ]"

# a burst: 40 quick clicks, none lost
n=$(steps); k=0; while [ $k -lt 20 ]; do send 52 07 80; send 52 07 7f; k=$((k+1)); done; sleep 1
check "a burst of 20 clicks gives 20 steps" "[ \$(steps) -eq \$((n+20)) ]"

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

if [ $fail -ne 0 ]; then echo "--- helper.log"; cat "$T/helper.log"; echo "--- am.log"; cat "$T/am.log" "$T/am.err"; fi
echo "$( [ $fail -eq 0 ] && echo PASSED || echo FAILED ): $fail failure(s)"
exit $fail
