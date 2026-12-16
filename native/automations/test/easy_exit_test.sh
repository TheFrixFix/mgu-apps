#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# easy_exit_test: easy-exit-helper against fake car services (fake_car), all on the car's libvsomeip3, in the build
# container. It speaks the line protocol of docs/automations-protocol.md ("Easy exit: the helper's line protocol").
# Usage (from native/automations/, via `make test`): test/easy_exit_test.sh BUILD_DIR
set -u
B=${1:-build}
T=$(mktemp -d /tmp/ee-helper.XXXXXX)
export LD_LIBRARY_PATH=$B/link
export VSOMEIP_CONFIGURATION=test/vsomeip-test.json
fail=0
ok()   { echo "ok   $1"; }
bad()  { echo "FAIL $1"; fail=$((fail+1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
# waits up to 10 s for a line matching the regex $2 in file $1
wait_for() { i=0; while ! grep -q -E "$2" "$1" 2>/dev/null; do i=$((i+1)); [ $i -gt 100 ] && return 1; sleep 0.1; done; }
# the lines of $1 matching $2, in order, joined with ","
lines() { grep -E "$2" "$1" | tr '\n' , ; }

ROUTER=; CAR=; H=; H2=
cleanup() { exec 3>&- 4>&- 5>&- 2>/dev/null; kill $H $H2 $CAR $ROUTER 2>/dev/null; wait 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT
trap '' PIPE   # a write to a helper that is gone fails; the checks say so

car() { echo "$*" >&4; wait_for "$T/car.log" "^done $*\$" || echo "# car did not take: $*"; }
to()  { echo "$*" >&3; }        # a line to the helper
start_helper() {  # $1: extra options
  rm -f "$T/h.in"; mkfifo "$T/h.in"
  : > "$T/h.out"; : > "$T/h.err"
  $B/easy-exit-helper ${1:-} < "$T/h.in" > "$T/h.out" 2> "$T/h.err" & H=$!
  exec 3> "$T/h.in"
}

check "helper's loader is the unit's /lib/ld-linux-x86-64.so.2" \
  "readelf -l $B/easy-exit-helper | grep -q 'interpreter: /lib/ld-linux-x86-64.so.2'"

$B/fake_audiomanager --router > "$T/router.log" 2>&1 & ROUTER=$!
wait_for "$T/router.log" "router up" || bad "router started"
sleep 1
mkfifo "$T/car.in"
$B/fake_car < "$T/car.in" > "$T/car.log" 2> "$T/car.err" & CAR=$!
exec 4> "$T/car.in"
wait_for "$T/car.log" "car up" || bad "fake car started"
sleep 0.5

start_helper
check "core-file limit 1 byte, soft and hard (no core dump for the crash handler)" \
  "wait_for /proc/$H/limits . && grep -E '^Max core file size +1 +1 +bytes' /proc/$H/limits >/dev/null"

# --- subscriptions
to "sub 1 0x1531 1 1 2 0x8002"
check "sub: ok once subscribed" "wait_for $T/h.out '^ok 1\$'"
check "  ...and the field's current value follows as an event" "wait_for $T/h.out '^ev 0x1531 0x8002 0a000112020a02\$'"
car notify 0x1531 1 0x8002 0a000112020c02
check "a change of the field comes as an event" "wait_for $T/h.out '^ev 0x1531 0x8002 0a000112020c02\$'"

to "sub 2 0xb519 1 1 1 0x8008 0x803e"
check "sub of two events in one eventgroup: one ok" "wait_for $T/h.out '^ok 2\$' && [ \$(grep -c '^ok 2' $T/h.out) -eq 1 ]"
car notify 0xb519 1 0x8008 0140
car notify 0xb519 1 0x803e 01
check "  ...and both events come" "wait_for $T/h.out '^ev 0xb519 0x8008 0140\$' && wait_for $T/h.out '^ev 0xb519 0x803e 01\$'"

# --- calls
to "call 3 0xb519 1 8 1 -"
check "call: ok with the reply's payload" "wait_for $T/h.out '^ok 3 0000\$'"
check "  ...the service got it, empty payload" "grep -q '^req 0xb519 1 8 -\$' $T/car.log"
to "call 4 0xb519 1 9 1 0102"
check "a call answered with an error: error <id> with the return code" "wait_for $T/h.out '^error 4 return code 0x01\$'"

# --- the diagnostic gateway: the method's ok, then the unit's answer as event 0x8001
to "sub 5 0xf8a6 128 1 1 0x8001"
check "sub to the gateway's answers: ok" "wait_for $T/h.out '^ok 5\$'"
to "call 6 0xf8a6 128 1 1 f26d2200000200000002d70200"
check "a position read: ok 00000001" "wait_for $T/h.out '^ok 6 00000001\$'"
check "  ...the gateway got the frame" "grep -q '^req 0xf8a6 128 1 f26d2200000200000002d70200\$' $T/car.log"
check "  ...and the seat module's answer comes as ev 0xf8a6 0x8001" \
  "wait_for $T/h.out '^ev 0xf8a6 0x8001 0000000cf0f271010f0b6d000362d702\$'"

# --- a STOP while another request is out and one more is held: the STOP goes out first
car delay 600
to "call 7 0xf8a6 128 1 1 f26d2e00000500000005d70800026400"
to "call 8 0xf8a6 128 1 1 f26d2200000200000002d70200"
sleep 0.2
to "call 9 0xf8a6 128 1 1 f26d2e00000500000005d70800000000 urgent"
check "all three answered" "wait_for $T/h.out '^ok 8 ' && grep -q '^ok 7 ' $T/h.out && grep -q '^ok 9 ' $T/h.out"
check "  ...the gateway got the job, then the STOP, then the held read" \
  "[ \"\$(grep '^req 0xf8a6' $T/car.log | tail -3 | awk '{print \$5}' | tr '\n' ,)\" = 'f26d2e00000500000005d70800026400,f26d2e00000500000005d70800000000,f26d2200000200000002d70200,' ]"
check "  ...the STOP was answered before the held read" "[ \$(grep -n '^ok 9 ' $T/h.out | cut -d: -f1) -lt \$(grep -n '^ok 8 ' $T/h.out | cut -d: -f1) ]"
car delay 20

# --- answers that never come, services that are not there or go
car silent on
to "call 10 0xf8a6 128 1 1 f26d10000001000000010300"
to "call 11 0xf8a6 128 1 1 f26d2200000200000002d70200"
check "a call not answered: error no reply (--call-timeout, 3 s)" "wait_for $T/h.out '^error 10 no reply\$'"
check "  ...then the held one goes out (and gets no reply either)" "wait_for $T/h.out '^error 11 no reply\$'"
car silent off
to "call 12 0xb513 1 25 1 -"
check "a call to a service that never comes: error not there (--service-wait, 2 s)" \
  "wait_for $T/h.out '^error 12 service 0xb513.1 not there\$'"

car silent on
to "call 13 0xf8a6 128 1 1 f26d2200000200000002d70200"
to "call 14 0xf8a6 128 1 1 f26d2200000200000002d70200"
sleep 0.3
car stop 0xf8a6 128
check "a service that goes is reported: down <svc> <inst>" "wait_for $T/h.out '^down 0xf8a6 128\$'"
check "  ...the call out to it fails: lost" "wait_for $T/h.out '^error 13 service 0xf8a6.128 lost\$'"
check "  ...the one held fails: not there" "wait_for $T/h.out '^error 14 service 0xf8a6.128 not there\$'"
to "call 15 0xf8a6 128 1 1 f26d2e00000500000005d70800000000 urgent"
check "  ...a call while it is gone fails at once" "wait_for $T/h.out '^error 15 service 0xf8a6.128 not there\$'"
car silent off
n=$(grep -c '^up 0xf8a6 128' $T/h.out)
car offer 0xf8a6 128
check "it comes back: up <svc> <inst>" "wait_for $T/h.out '^up 0xf8a6 128\$' && [ \$(grep -c '^up 0xf8a6 128' $T/h.out) -gt $n ]"
to "call 16 0xf8a6 128 1 1 f26d2200000200000002d70200"
check "  ...calls work again, and the subscription is back (the answer comes as an event)" \
  "wait_for $T/h.out '^ok 16 00000001\$' && [ \$(grep -c '^ev 0xf8a6 0x8001 0000000cf0f271010f0b6d000362d702' $T/h.out) -ge 3 ]"
car stop 0x1531 1
wait_for $T/h.out '^down 0x1531 1$'
car offer 0x1531 1
check "a field's service that comes back: its value comes again, no new sub needed" \
  "wait_for $T/h.out '^up 0x1531 1\$' && wait_for $T/h.out '^ev 0x1531 0x8002 0a000112020a02\$'"

# --- bad lines
to "call 17 0xf8a6 128 1 1 f26"
to "call 18 0xf8a6 128 1 1 -- urgent"
to "frob 19"
to "hello"
to "sub 20 0x1531"
check "a payload of odd length: error" "wait_for $T/h.out '^error 17 bad call'"
check "a payload that isn't hex: error" "wait_for $T/h.out '^error 18 bad call'"
check "an unknown request: error" "wait_for $T/h.out '^error 19 unknown request: frob\$'"
check "a line without an id: logged, nothing on stdout" "wait_for $T/h.err 'ignored a line without an id: hello' && ! grep -q hello $T/h.out"
check "a sub without its eventgroup: error" "wait_for $T/h.out '^error 20 bad sub'"

# --- beside another client on the gateway (on the car: Comfort's own helper)
mkfifo "$T/h2.in"
$B/easy-exit-helper --name other-client < "$T/h2.in" > "$T/h2.out" 2> "$T/h2.err" & H2=$!
exec 5> "$T/h2.in"
echo "sub 1 0xf8a6 128 1 1 0x8001" >&5
wait_for "$T/h2.out" '^ok 1$'
echo "call 2 0xf8a6 128 1 1 f26d10000001000000010300" >&5
to "call 21 0xf8a6 128 1 1 f26d2200000200000002d70200"
check "two clients on the gateway: each gets its own call's ok" "wait_for $T/h2.out '^ok 2 00000001\$' && wait_for $T/h.out '^ok 21 00000001\$'"
check "  ...and both see every answer event (the core matches by unit, service and echo)" \
  "wait_for $T/h.out '^ev 0xf8a6 0x8001 0000000bf0f271010f0b6d00025003\$' && wait_for $T/h2.out '^ev 0xf8a6 0x8001 0000000cf0f271010f0b6d000362d702\$'"
exec 5>&-
i=0; while kill -0 $H2 2>/dev/null && [ $i -lt 50 ]; do i=$((i+1)); sleep 0.1; done
check "EOF on stdin (the backend gone): the helper stops" "! kill -0 $H2 2>/dev/null"
wait $H2; rc=$?; H2=
check "  ...with exit code 0" "[ $rc -eq 0 ]"

kill -TERM $H; i=0; while kill -0 $H 2>/dev/null && [ $i -lt 50 ]; do i=$((i+1)); sleep 0.1; done
check "SIGTERM stops the helper within 5 s" "! kill -0 $H 2>/dev/null"
wait $H; rc=$?; H=
check "  ...with exit code 0" "[ $rc -eq 0 ]"
$B/easy-exit-helper --call-timeout x </dev/null 2>/dev/null; rc=$?
check "a bad option: usage, exit 2" "[ $rc -eq 2 ]"

if [ $fail -ne 0 ]; then echo "--- h.out"; cat "$T/h.out"; echo "--- h.err"; cat "$T/h.err"; echo "--- h2"; cat "$T/h2.out" "$T/h2.err"; echo "--- car.log"; cat "$T/car.log" "$T/car.err"; fi
echo "$( [ $fail -eq 0 ] && echo PASSED || echo FAILED ): $fail failure(s)"
exit $fail
