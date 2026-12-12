#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# guard.sh boot against a fake root: strikes, the master switch's flag file, merging other preloads.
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

echo "$( [ $fail -eq 0 ] && echo PASSED || echo FAILED ): $((n-fail))/$n"
exit $fail
