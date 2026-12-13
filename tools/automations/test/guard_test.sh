#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# guard.sh boot and check against a fake root: strikes, the master switch's flag file, merging other preloads,
# and check's reset of the strikes once the HMI has run with the hook for 60 s.
# Usage: test/guard_test.sh (any POSIX sh; test/guard-busybox.sh runs it under BusyBox 1.27, the car's sh)
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
G=$HERE/preload/guard.sh
T=$(mktemp -d /tmp/guard-test.XXXXXX)
trap 'rm -rf "$T"' EXIT
fail=0; n=0
check() { n=$((n+1)); if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fail=$((fail+1)); fi; }

export GUARD_D=$T/var/opt/automations GUARD_RUN=$T/run/automations-hook.env GUARD_SYSTEMCTL=$T/systemctl
mkdir -p "$GUARD_D/current" "$T/run"
# a fake `systemctl cat hmi.service`: the unit's own preload, mgu-inputgate's drop-in and ours
echo 'LD_PRELOAD=/var/opt/mgu-inputgate/current/mgu-inputgate.so' > "$T/run/mgu-inputgate.env"
cat > "$T/systemctl" <<EOS
#!/bin/sh
if [ "\$1" = is-active ]; then [ -e "$T/hmi-active" ]; exit; fi
cat <<'EOC'
# /lib/systemd/system/hmi.service
[Service]
Environment="LD_PRELOAD=/usr/lib/libbase.so"
ExecStart=/usr/bin/HmiMain3D
# /etc/systemd/system/hmi.service.d/zz-mgu-inputgate.conf
[Service]
EnvironmentFile=-$T/run/mgu-inputgate.env
# /etc/systemd/system/hmi.service.d/zzz-automations-hook.conf
[Service]
EnvironmentFile=-$T/run/automations-hook.env
EOC
EOS
chmod +x "$T/systemctl"
SO=$GUARD_D/current/libroller-remap-hook.so
boot() { sh "$G" boot > "$T/out" 2>&1; }
strikes() { cat "$GUARD_D/hook-strikes" 2>/dev/null || echo none; }

boot
check "not installed: no env file, no strike" "[ ! -e '$GUARD_RUN' ] && [ \"\$(strikes)\" = none ]"

: > "$SO"
boot
check "installed: env file with every preload, ours last" \
  "[ \"\$(cat '$GUARD_RUN')\" = 'LD_PRELOAD=/usr/lib/libbase.so /var/opt/mgu-inputgate/current/mgu-inputgate.so $SO' ]"
check "  ...and strike 1" "[ \"\$(strikes)\" = 1 ]"

: > "$GUARD_D/hook-disabled"
boot
check "master off (flag): no env file" "[ ! -e '$GUARD_RUN' ]"
check "  ...not a strike" "[ \"\$(strikes)\" = 1 ]"
check "  ...and says why" "grep -q 'master switch off' '$T/out'"
boot
check "  ...still not a strike on the next boot" "[ \"\$(strikes)\" = 1 ]"

rm "$GUARD_D/hook-disabled"
boot
check "master on again: env file back, strike 2" "[ -e '$GUARD_RUN' ] && [ \"\$(strikes)\" = 2 ]"
boot
check "two strikes: left out" "[ ! -e '$GUARD_RUN' ] && grep -q 'did not stay up' '$T/out'"
check "  ...count stays at 2" "[ \"\$(strikes)\" = 2 ]"

echo 0 > "$GUARD_D/hook-strikes"
echo garbage > "$GUARD_D/hook-strikes"
boot
check "an unreadable count counts as 0" "[ \"\$(strikes)\" = 1 ] && [ -e '$GUARD_RUN' ]"

rm -f "$T/run/mgu-inputgate.env"; echo 0 > "$GUARD_D/hook-strikes"
boot
check "mgu-inputgate left out by its own guard: ours alone after the unit's own" \
  "[ \"\$(cat '$GUARD_RUN')\" = 'LD_PRELOAD=/usr/lib/libbase.so $SO' ]"

# ---- check: resets the strikes once HmiMain3D has run 60 s with the hook, and only then
export GUARD_PROC=$T/proc GUARD_CHECK_WAIT=0 GUARD_CHECK_ONCE=1
mkdir -p "$T/proc/1" "$T/proc/925"
echo systemd > "$T/proc/1/comm"; echo HmiMain3D > "$T/proc/925/comm"
# ran: seconds HmiMain3D has been up (uptime 1000 s; stat field 22, the start time, in 1/100 s)
hmi() {
    echo "1000.42 900.00" > "$T/proc/uptime"
    echo "925 (HmiMain3D) S 1 925 925 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 30 0 $(( (1000 - $1) * 100 )) 1 2 3" > "$T/proc/925/stat"
    { echo "7f00 r-xp 0 00:00 0 /var/opt/mgu-inputgate/current/mgu-inputgate.so"
      [ "$2" = hook ] && echo "7f01 r-xp 0 00:00 0 $SO"; } > "$T/proc/925/maps"
}
run_check() { echo 2 > "$GUARD_D/hook-strikes"; sh "$G" check > "$T/out" 2>&1; }

: > "$T/hmi-active"
hmi 100 hook; run_check
check "check: HMI up 100 s with the hook: strikes back to 0" "[ \"\$(strikes)\" = 0 ] && grep -q 'healthy with it' '$T/out'"
hmi 30 hook; run_check
check "check: up only 30 s: strikes kept" "[ \"\$(strikes)\" = 2 ] && ! grep -q healthy '$T/out'"
hmi 100 nohook; run_check
check "check: hook not in the HMI's maps (left out): strikes kept" "[ \"\$(strikes)\" = 2 ]"
rm -f "$T/hmi-active"; hmi 100 hook; run_check
check "check: hmi.service not active: strikes kept" "[ \"\$(strikes)\" = 2 ]"
: > "$T/hmi-active"; echo something-else > "$T/proc/925/comm"; run_check
check "check: no HmiMain3D process: strikes kept" "[ \"\$(strikes)\" = 2 ]"
echo HmiMain3D > "$T/proc/925/comm"

# without GUARD_CHECK_ONCE it never exits (a stopped service can restart the head unit)
unset GUARD_CHECK_ONCE
hmi 100 hook; echo 2 > "$GUARD_D/hook-strikes"
sh "$G" check > "$T/out" 2>&1 & cpid=$!
i=0; while [ "$(strikes)" != 0 ] && [ $i -lt 30 ]; do i=$((i+1)); sleep 0.1; done
sleep 1
check "check: still running after its look (sleeps on)" "kill -0 $cpid 2>/dev/null"
check "  ...having reset the strikes" "[ \"\$(strikes)\" = 0 ]"
# its `sleep 86400` child first (killing the shell alone would leave it behind)
pkill -P $cpid sleep 2>/dev/null; kill $cpid 2>/dev/null; wait $cpid 2>/dev/null
check "  ...and nothing of it is left after the test ends it" "! pgrep -P $cpid >/dev/null 2>&1 && ! kill -0 $cpid 2>/dev/null"

echo "$( [ $fail -eq 0 ] && echo PASSED || echo FAILED ): $((n-fail))/$n"
exit $fail
