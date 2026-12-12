#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# DRAFT, UNTESTED (bench or car). Boot guard for libroller-remap-hook.so in the iDrive 7 HMI (hmi.service,
# HmiMain3D). Adapted from mgu-inputgate's guard.sh (references/mgu-inputgate/guard.sh, the Controller gate tool):
# its strikes, check and the awk that collects the other preloads.
#   guard.sh boot    (automations-hook-guard.service, before hmi.service) writes /run/automations-hook.env
#   guard.sh check   (automations-hook-check.service, after hmi.service) resets the strikes once the HMI has run
#                    with the hook for 60 s, then sleeps forever (a stopped service makes the unit reboot)
#
# Several preloads: systemd reads EnvironmentFile= lines in drop-in name order and a later LD_PRELOAD replaces
# an earlier one. Our drop-in is zzz-*, after mgu-inputgate's zz-*, and this guard runs after
# mgu-inputgate-guard.service, so the line we write carries every other preload too (the unit's own
# Environment= value and other tools' /run/*.env files), with ours last.
# The master switch: while $FLAG exists (the backend writes it) the hook is left out; that is not a strike.
# Paths overridable for tests (test/guard_test.sh): GUARD_D, GUARD_RUN, GUARD_SYSTEMCTL.
D=${GUARD_D:-/var/opt/automations}
SO=$D/current/libroller-remap-hook.so
RUN=${GUARD_RUN:-/run/automations-hook.env}
FLAG=$D/hook-disabled
N=$D/hook-strikes
SYSTEMCTL=${GUARD_SYSTEMCTL:-systemctl}
MAX=2
UNIT=hmi.service
PROC=HmiMain3D

strikes() { n=$(cat "$N" 2>/dev/null); case "$n" in ''|*[!0-9]*) n=0;; esac; echo "$n"; }

# Every LD_PRELOAD library the HMI would get without us, in order, no duplicates.
others() {
    $SYSTEMCTL cat "$UNIT" --no-pager 2>/dev/null | awk '
        /^# \// { ours = index($0, "automations") > 0; next }
        ours { next }
        /^[ \t]*Environment=/ && index($0, "LD_PRELOAD=") {
            v = substr($0, index($0, "LD_PRELOAD=") + 11); q = index(v, "\""); if (q) v = substr(v, 1, q - 1)
            print "lib " v }
        /^[ \t]*EnvironmentFile=/ { f = substr($0, index($0, "=") + 1); sub(/^-/, "", f); print "file " f }' |
    while read -r kind v; do
        if [ "$kind" = file ]; then [ -f "$v" ] && sed -n 's/^[ \t]*LD_PRELOAD=//p' "$v" | tr -d '"'; else echo "$v"; fi
    done | tr ': ' '\n\n' | grep -v '^$' | grep -v 'libroller-remap-hook' | awk '!seen[$0]++' | tr '\n' ' ' | sed 's/ $//'
}

case "${1:-}" in
boot)
    rm -f "$RUN"
    [ -f "$SO" ] || exit 0
    if [ -e "$FLAG" ]; then echo "roller-remap hook left out: Automations master switch off"; exit 0; fi
    # loaded whatever the user's setting: with the helper stopped the hook passes every roller turn on, so
    # turning the feature on or off needs no HMI restart (docs/automations-protocol.md)
    n=$(strikes)
    if [ "$n" -ge $MAX ]; then
        echo "roller-remap hook left out: $PROC did not stay up with it $n boots in a row"
        exit 0
    fi
    echo $((n + 1)) > "$N"; sync
    o=$(others)
    echo "LD_PRELOAD=${o:+$o }$SO" > "$RUN"
    ;;
check)
    sleep 120
    p=$(pidof $PROC 2>/dev/null | cut -d' ' -f1)
    if [ -n "$p" ] && grep -q libroller-remap-hook.so "/proc/$p/maps" 2>/dev/null && systemctl is-active -q $UNIT; then
        up=$(cut -d. -f1 /proc/uptime); st=$(cut -d')' -f2 "/proc/$p/stat" | awk '{print $20}')
        [ $((up - st / 100)) -ge 60 ] && { echo 0 > "$N"; sync; echo "roller-remap hook: $PROC healthy with it"; }
    fi
    while :; do sleep 86400; done
    ;;
esac
exit 0
