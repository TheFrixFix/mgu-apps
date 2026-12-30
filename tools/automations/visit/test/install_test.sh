#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# The hand install (out/automations-visit.js) against a fake head-unit root, as the car runs it: Node 8.16.2 reading
# the bundle on stdin, BusyBox 1.27 for sh, find, stat, df, sync; a fake `mount` (flips / between ro and rw in the
# fake /proc/mounts) and a fake `systemctl`, both recording every call. Run by test/docker.sh in a container.
#   install, then uninstall: the snapshot file list (temp/snapshot.sh's find | stat, times included) is identical
#   re-runs change nothing; a failure part-way leaves nothing; refusals write nothing; the installed guard keeps its
#   strikes and the master flag; the roller test and backend run scripts end by themselves and leave /run clean.
set -u
B=${BUNDLE:-/tool/visit/out/automations-visit.js}
V=$(cd "$(dirname "$0")/.." && pwd)
VER=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$V/../component.json" | head -1)   # the service version the bundle installs
T=$(mktemp -d /tmp/visit-test.XXXXXX)
trap 'rm -rf "$T"' EXIT
R=$T/root; CALLS=$T/calls; BIN=$T/bin
fail=0; n=0
check() { n=$((n+1)); if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fail=$((fail+1)); [ -n "${3:-}" ] && sed 's/^/     | /' "$3" | tail -15; fi; }

# ---- tools: BusyBox applets first, then the fakes
mkdir -p "$BIN"
for a in sh find stat xargs sort df sync touch cmp cat grep sed awk tr ls rm mkdir rmdir mv cp sleep kill head tail wc cut date ps readlink dirname; do ln -s /bin/busybox "$BIN/$a"; done
cat > "$BIN/mount" <<EOS
#!/bin/sh
echo "mount \$*" >> "$CALLS"
[ -n "\${FAKE_MOUNT_FAIL:-}" ] && { echo "mount: permission denied"; exit 1; }
case "\$*" in
  "-o remount,rw /") sed -i 's#^/dev/root / ext4 ro,#/dev/root / ext4 rw,#' "$R/proc/mounts";;
  "-o remount,ro /") sed -i 's#^/dev/root / ext4 rw,#/dev/root / ext4 ro,#' "$R/proc/mounts";;
  *) exit 1;;
esac
EOS
cat > "$BIN/systemctl" <<EOS
#!/bin/sh
echo "systemctl \$*" >> "$CALLS"
case "\$1" in
  --version) echo "systemd 234";;
  is-active) case "\$2" in app-privacy.service|hmi.service|mgu-inputgate*) echo active;; *) echo inactive; exit 3;; esac;;
  cat) cat <<'EOC'
# /lib/systemd/system/hmi.service
[Service]
ExecStart=/usr/bin/HmiMain3D
# /etc/systemd/system/hmi.service.d/zz-mgu-inputgate.conf
[Service]
EnvironmentFile=-$R/run/mgu-inputgate.env
# /etc/systemd/system/hmi.service.d/zzz-automations-hook.conf
[Service]
EnvironmentFile=-$R/run/automations-hook.env
EOC
  ;;
  *) exit 1;;
esac
EOS
chmod +x "$BIN/mount" "$BIN/systemctl"
export PATH="$BIN:$PATH" AUTOMATIONS_VISIT_ROOT=$R

# ---- the fake unit
w() { mkdir -p "$(dirname "$R/$1")"; printf '%s\n' "$2" > "$R/$1"; }
w usr/bin/HmiMain3D x; w usr/bin/nsm_control x
w var/opt/mgu-inputgate/current/mgu-inputgate.so x; w var/opt/iteriodev-comfort/data.json '{}'
w var/opt/mgu-deploy/state.json '{}'
w etc/systemd/system/mgu-inputgate-guard.service '[Service]'
w etc/systemd/system/hmi.service.d/zz-mgu-inputgate.conf '[Service]'
w etc/recmgr-restartlist.conf '[Whitelist]
hmi
[WhitelistExitSuccess]'
w etc/crashhandler-restartlist.conf '[Whitelist]
HmiMain3D
hmictl'
w proc/mounts '/dev/root / ext4 ro,noatime 0 0
/dev/mmcblk0p10 /var/opt ext4 rw,noatime 0 0'
w proc/sys/kernel/random/boot_id 0b1d-test; w proc/uptime '1000.00 900.00'; w proc/sys/kernel/core_pattern '|/usr/bin/crashhandler'
w proc/925/comm HmiMain3D; w proc/925/cmdline /usr/bin/HmiMain3D; w proc/925/status 'Name: HmiMain3D
Uid:	5000	5000	5000	5000'
w proc/925/maps '7f00 r-xp 0 00:00 0 /var/opt/mgu-inputgate/current/mgu-inputgate.so'
printf 'LD_PRELOAD=/var/opt/mgu-inputgate/current/mgu-inputgate.so\0' > "$R/proc/925/environ"
w run/mgu-inputgate.env 'LD_PRELOAD=/var/opt/mgu-inputgate/current/mgu-inputgate.so'
mkdir -p "$R/var/opt/iteriodev-comfort/current"
cat > "$R/var/opt/iteriodev-comfort/current/hmictl" <<'EOS'
#!/bin/sh
echo ok; echo "ev $2 0x8007 80"; trap 'exit 0' TERM; while :; do sleep 1; done
EOS
chmod +x "$R/var/opt/iteriodev-comfort/current/hmictl"
# old times on every folder, so a parent's time that is not put back shows
find "$R/var" "$R/etc" -type d | xargs touch -d '2026-01-02 03:04:05'

snap() { ( cd "$R" && find var/opt etc -xdev | sort | xargs stat -c '%Y %s %a %U:%G %n' ); }
vis() { : > "$CALLS"; env ${VENV:-} node - "$@" < "$B" > "$T/out" 2>&1; echo $? > "$T/rc"; }   # VENV: extra NAME=value for the run
rc() { cat "$T/rc"; }
calls() { grep -c "^$1" "$CALLS" 2>/dev/null || true; }
rootro() { grep -q '^/dev/root / ext4 ro,' "$R/proc/mounts"; }
snap > "$T/s0"

# ---- check and the dry runs: read-only
vis check
check "check on a clean unit: ok to install (exit 0)" "[ \$(rc) = 0 ] && grep -q 'result: ok to install' '$T/out'" "$T/out"
check "  ...shows the HMI's uid, inputgate, the lists and nsm_control" "grep -q 'uid 5000' '$T/out' && grep -q 'mgu-inputgate.so in its maps: yes' '$T/out' && grep -q 'hmi in \[Whitelist\]: yes' '$T/out' && grep -q '/usr/bin/nsm_control' '$T/out'" "$T/out"
check "  ...writes nothing, never mounts" "snap | cmp -s - '$T/s0' && [ \$(calls mount) = 0 ]"
vis install
check "install without --go: dry run, lists the 29 writes, writes nothing" "[ \$(rc) = 0 ] && [ \$(grep -c -E '^  (mkdir|file|link) ' '$T/out') = 29 ] && snap | cmp -s - '$T/s0' && [ \$(calls mount) = 0 ]" "$T/out"

# ---- install
vis install --go
snap > "$T/s1"
check "install --go: exit 0" "[ \$(rc) = 0 ] && grep -q 'result: installed $VER' '$T/out'" "$T/out"
check "  ...every file with its sha256 and mode, current -> versions/$VER" \
  "[ \"\$(readlink $R/var/opt/automations/current)\" = versions/$VER ] && [ \"\$(stat -c %a $R/var/opt/automations/versions/$VER/roller-remap-helper)\" = 755 ] && [ \"\$(stat -c %a $R/var/opt/automations/versions/$VER/lib/hook.js)\" = 644 ] && cmp -s $R/var/opt/automations/versions/$VER/guard.sh $V/../preload/guard.sh"
check "  ...the two units and the hmi drop-in, byte for byte" \
  "cmp -s $R/etc/systemd/system/automations-hook-guard.service $V/../preload/automations-hook-guard.service && cmp -s $R/etc/systemd/system/automations-hook-check.service $V/../preload/automations-hook-check.service && cmp -s $R/etc/systemd/system/hmi.service.d/zzz-automations-hook.conf $V/../preload/hmi.service.d-zzz-automations-hook.conf"
check "  ...nothing else changed: 29 new entries in the file list, and 3 parent folders' times" \
  "[ \$(awk 'NR==FNR{a[\$0];next} !(\$0 in a)' '$T/s0' '$T/s1' | wc -l) -eq 32 ] && [ \"\$(awk 'NR==FNR{a[\$0];next} !(\$0 in a)' '$T/s1' '$T/s0' | awk '{print \$NF}' | tr '\\n' ' ')\" = 'etc/systemd/system etc/systemd/system/hmi.service.d var/opt ' ]"
check "  .../ remounted rw then ro, once each, and read-only now" "[ \"\$(grep mount '$CALLS' | tr '\n' ,)\" = 'mount -o remount,rw /,mount -o remount,ro /,' ] && rootro"
check "  ...no systemctl but read-only queries (no daemon-reload, start, stop)" "! grep -v -E '^systemctl (is-active|--version)' '$CALLS' | grep -q systemctl"
check "  ...no temp files left" "! find '$R' -name '*.tmp-*' | grep -q ."
check "  ...the boot-read lists untouched" "grep -q '^hmi\$' $R/etc/recmgr-restartlist.conf && ! grep -q automations $R/etc/recmgr-restartlist.conf $R/etc/crashhandler-restartlist.conf"
vis install --go
check "install --go again: already installed, nothing written, no mount" "[ \$(rc) = 0 ] && grep -q 'already installed' '$T/out' && snap | cmp -s - '$T/s1' && [ \$(calls mount) = 0 ]" "$T/out"
vis status
check "status: installed, hook not loaded yet" "grep -q 'result: installed; hook not loaded' '$T/out'" "$T/out"
vis check
check "check on the installed unit says so" "grep -q 'ours on the unit: installed' '$T/out'" "$T/out"

# ---- the installed guard: a simulated boot through the units' own ExecStart line
GUARD="$R/var/opt/automations/current/guard.sh"
gboot() { GUARD_D=$R/var/opt/automations GUARD_RUN=$R/run/automations-hook.env sh "$GUARD" boot > "$T/gout" 2>&1; }
check "the unit's ExecStart runs the installed guard.sh" "grep -q '^ExecStart=/bin/sh /var/opt/automations/current/guard.sh boot\$' $R/etc/systemd/system/automations-hook-guard.service"
gboot
check "boot 1: the env file has mgu-inputgate.so, then the hook; strike 1" \
  "[ \"\$(cat $R/run/automations-hook.env)\" = 'LD_PRELOAD=/var/opt/mgu-inputgate/current/mgu-inputgate.so $R/var/opt/automations/current/libroller-remap-hook.so' ] && [ \$(cat $R/var/opt/automations/hook-strikes) = 1 ]" "$T/gout"
touch "$R/var/opt/automations/hook-disabled"; gboot
check "master flag set: hook left out, no strike" "[ ! -e $R/run/automations-hook.env ] && [ \$(cat $R/var/opt/automations/hook-strikes) = 1 ]" "$T/gout"
rm "$R/var/opt/automations/hook-disabled"; gboot; gboot
check "two boots without the check's reset: left out, strikes stay 2" "[ ! -e $R/run/automations-hook.env ] && [ \$(cat $R/var/opt/automations/hook-strikes) = 2 ] && grep -q 'did not stay up' '$T/gout'" "$T/gout"
echo '{"version":1,"master":{"enabled":true},"rollerRemap":{"enabled":true}}' > "$R/var/opt/automations/settings.json"
touch "$R/var/opt/automations/hook-disabled"
rm -f "$R/run/automations-hook.env"

# ---- uninstall
printf '/var/opt/automations/current/roller-remap-helper --verbose\0' > "$T/cmd"; mkdir -p "$R/proc/4242"; cp "$T/cmd" "$R/proc/4242/cmdline"; echo roller-remap-he > "$R/proc/4242/comm"
vis uninstall --go
check "uninstall while a hand-run helper runs: refused, nothing removed, no mount" "[ \$(rc) = 3 ] && grep -q 'still running: 4242' '$T/out' && [ -e $R/var/opt/automations/current ] && [ \$(calls mount) = 0 ]" "$T/out"
rm -rf "$R/proc/4242"
mkdir -p "$R/proc/4243"; printf '/bin/sh\0/var/opt/automations/current/guard.sh\0check\0' > "$R/proc/4243/cmdline"; echo sh > "$R/proc/4243/comm"
vis uninstall
check "uninstall without --go: dry run, names the tool's own files beside versions/" "[ \$(rc) = 0 ] && grep -q 'dry run, nothing removed' '$T/out' && grep -q 'beside its versions: /var/opt/automations/hook-strikes' '$T/out' && grep -q 'settings.json' '$T/out' && [ -e $R/var/opt/automations ]" "$T/out"
vis uninstall --go
check "uninstall --go (the check service's sh still running): exit 0" "[ \$(rc) = 0 ] && grep -q 'result: removed' '$T/out' && grep -q 'keeps running from the removed script' '$T/out'" "$T/out"
check "  ...file list identical to before the install, times included" "snap | cmp -s - '$T/s0'"
check "  .../ rw then ro, and read-only now" "[ \"\$(grep mount '$CALLS' | tr '\n' ,)\" = 'mount -o remount,rw /,mount -o remount,ro /,' ] && rootro"
check "  ...no systemctl stop or reload" "! grep -v -E '^systemctl (is-active|--version)' '$CALLS' | grep -q systemctl"
rm -rf "$R/proc/4243"
vis uninstall --go
check "uninstall --go again: nothing to remove, no mount, no change" "[ \$(rc) = 0 ] && grep -q 'nothing to remove' '$T/out' && [ \$(calls mount) = 0 ] && snap | cmp -s - '$T/s0'" "$T/out"
vis status
check "status after: absent" "grep -q 'result: absent' '$T/out'" "$T/out"

# ---- a failure part-way: rolled back
for at in file:roller-remap-helper link etc:automations-hook-check.service etc:zzz-automations-hook.conf manifest; do
  VENV="AUTOMATIONS_VISIT_FAIL_AT=$at"; vis install --go; VENV=
  check "failure at $at: exit 1, file list as before, / read-only" "[ \$(rc) = 1 ] && grep -q 'rolled back' '$T/out' && snap | cmp -s - '$T/s0' && rootro && ! find '$R' -name '*.tmp-*' | grep -q ." "$T/out"
done
export FAKE_MOUNT_FAIL=1; vis install --go; unset FAKE_MOUNT_FAIL
check "remount read-write refused: /var/opt part rolled back, nothing left" "[ \$(rc) = 1 ] && grep -q 'remount of / read-write failed' '$T/out' && snap | cmp -s - '$T/s0'" "$T/out"

# ---- refusals: nothing written
sed -i 's#^/dev/root / ext4 ro,#/dev/root / ext4 rw,#' "$R/proc/mounts"
vis install --go
check "/ found read-write (another writer): refused, nothing written, no mount" "[ \$(rc) = 3 ] && snap | cmp -s - '$T/s0' && [ \$(calls mount) = 0 ]" "$T/out"
sed -i 's#^/dev/root / ext4 rw,#/dev/root / ext4 ro,#' "$R/proc/mounts"
mkdir -p "$R/proc/777"; printf 'node\0/var/opt/mgu-deploy/current/mgu-deploy.js\0install\0' > "$R/proc/777/cmdline"; echo node > "$R/proc/777/comm"
vis install --go
check "mgu-deploy running: refused, nothing written" "[ \$(rc) = 3 ] && grep -q 'mgu-deploy is running' '$T/out' && snap | cmp -s - '$T/s0'" "$T/out"
rm -rf "$R/proc/777"
echo "777 x" > "$R/var/opt/mgu-deploy/lock"; mkdir -p "$R/proc/777"
snap > "$T/s0l"
vis install --go
check "mgu-deploy's lock held by a live pid: refused" "[ \$(rc) = 3 ] && grep -q 'holds its lock' '$T/out' && snap | cmp -s - '$T/s0l'" "$T/out"
rm -rf "$R/proc/777"; rm "$R/var/opt/mgu-deploy/lock"; touch -d '2026-01-02 03:04:05' "$R/var/opt/mgu-deploy"
mkdir -p "$R/var/opt/automations/versions/9.9.9"; echo store > "$R/var/opt/automations/versions/9.9.9/automations.js"
find "$R/var/opt" -type d | xargs touch -d '2026-01-02 03:04:05'; snap > "$T/sf"
vis install --go
check "a foreign /var/opt/automations (a Store install): install refused" "[ \$(rc) = 3 ] && snap | cmp -s - '$T/sf'" "$T/out"
vis uninstall --go
check "  ...and uninstall refuses to remove it" "[ \$(rc) = 3 ] && grep -q 'not ours' '$T/out' && snap | cmp -s - '$T/sf'" "$T/out"
rm -rf "$R/var/opt/automations"; touch -d '2026-01-02 03:04:05' "$R/var/opt"
check "  (fake unit back to its first state)" "snap | cmp -s - '$T/s0'"

# ---- a part-install left by hand (one unit file removed): install refuses, uninstall clears it
vis install --go
sed -i 's#^/dev/root / ext4 ro,#/dev/root / ext4 rw,#' "$R/proc/mounts"; rm "$R/etc/systemd/system/automations-hook-check.service"; sed -i 's#^/dev/root / ext4 rw,#/dev/root / ext4 ro,#' "$R/proc/mounts"
vis install --go
check "part-install there: install refuses" "[ \$(rc) = 3 ] && grep -q 'run uninstall first' '$T/out'" "$T/out"
vis uninstall --go
check "  ...uninstall removes the rest (exit 0, nothing of ours left)" "[ \$(rc) = 0 ] && [ ! -e $R/var/opt/automations ] && [ ! -e $R/etc/systemd/system/automations-hook-guard.service ]" "$T/out"

# ---- no hmi.service.d before: install makes it, uninstall removes it
find "$R/var" "$R/etc" -type d | xargs touch -d '2026-01-02 03:04:05'
mv "$R/etc/systemd/system/hmi.service.d/zz-mgu-inputgate.conf" "$T/zz.conf"; rmdir "$R/etc/systemd/system/hmi.service.d"; touch -d '2026-01-02 03:04:05' "$R/etc/systemd/system"
snap > "$T/s2"
vis install --go
check "no hmi.service.d: install makes it" "[ \$(rc) = 0 ] && [ -f $R/etc/systemd/system/hmi.service.d/zzz-automations-hook.conf ]" "$T/out"
vis uninstall --go
check "  ...uninstall removes it again: file list identical" "[ \$(rc) = 0 ] && [ ! -e $R/etc/systemd/system/hmi.service.d ] && snap | cmp -s - '$T/s2'" "$T/out"

# ---- a parent changed by someone else after install: its time is left alone
vis install --go
sleep 1; touch "$R/etc/systemd/system/other.service"
vis uninstall --go
check "a parent changed by another writer since install keeps its new time" "[ \$(rc) = 0 ] && [ \$(stat -c %Y $R/etc/systemd/system) != \$(grep ' etc/systemd/system\$' '$T/s2' | cut -d' ' -f1) ]" "$T/out"
rm "$R/etc/systemd/system/other.service"
mkdir "$R/etc/systemd/system/hmi.service.d"; mv "$T/zz.conf" "$R/etc/systemd/system/hmi.service.d/zz-mgu-inputgate.conf"
find "$R/var" "$R/etc" -type d | xargs touch -d '2026-01-02 03:04:05'

# ---- the roller test and backend run scripts, with a stand-in helper, on the installed tree
vis install --go
cat > "$T/helper" <<'EOS'
#!/bin/sh
d=$(dirname "${ROLLER_REMAP_SOCKET:-$AUTOMATIONS_VISIT_ROOT/run/roller-remap/roller.sock}"); mkdir -p "$d"
echo "roller-remap-helper: listening ($*)" >&2; echo "roller-remap-helper: AudioManager CommandControl available" >&2
trap 'echo "roller-remap-helper: stopping (signal 15)" >&2; exit 0' TERM
while :; do sleep 1; done
EOS
chmod +x "$T/helper"
echo '7f01 r-xp 0 00:00 0 /var/opt/automations/current/libroller-remap-hook.so' >> "$R/proc/925/maps"
start=$(date +%s)
export ROLLER_TEST_HELPER=$T/helper; sh -s 2 2 < "$V/roller-test.sh" > "$T/rt" 2> "$T/rte"
took=$(( $(date +%s) - start ))
check "roller-test.sh 2 2: ends by itself in about 4 s" "[ $took -ge 3 ] && [ $took -le 8 ] && grep -q 'roller-test end' '$T/rt'" "$T/rt"
check "  ...saw the hook and inputgate, passed the HMI's uid to the helper" "grep -q 'hook in the HMI: yes; mgu-inputgate.so: yes' '$T/rt' && grep -q 'listening (--verbose --accel off --uid 5000)' '$T/rt'" "$T/rt"
check "  ...both subscriptions and the helper's lines in one stream" "grep -q 'ev 0xb505' '$T/rt' && grep -q 'ev 0xb020' '$T/rt' && grep -q 'helper stopped (exit 0)' '$T/rt'" "$T/rt"
sleep 1
check "  ...nothing of it left running, and /run/roller-remap removed" "! ps | grep -v grep | grep -q -E 'hmictl sub|$T/helper' && [ ! -e $R/run/roller-remap ] && grep -q 'roller-remap: gone' '$T/rt'"
sh -s 1 1 medium < "$V/roller-test.sh" > "$T/rt" 2> "$T/rte"
check "roller-test.sh 1 1 medium: the helper gets --accel medium" "grep -q 'listening (--verbose --accel medium --uid 5000)' '$T/rt' && grep -q 'roller-test end' '$T/rt'" "$T/rt"
sh -s 1 1 max < "$V/roller-test.sh" > "$T/rt" 2> "$T/rte"; rc=$?
check "  ...an unknown level: refused, exit 2, nothing started" "[ $rc -eq 2 ] && grep -q 'acceleration must be' '$T/rt' && ! grep -q listening '$T/rt'" "$T/rt"
sleep 1
mkdir -p "$R/run"
start=$(date +%s)
sh -s 60 < "$V/backend-run.sh" > "$T/br" 2> "$T/bre"
took=$(( $(date +%s) - start ))
check "backend-run.sh 60: the real automations.js on Node 8, ends by itself in about 63 s" "[ $took -ge 60 ] && [ $took -le 75 ] && grep -q 'backend stopped' '$T/br'" "$T/br"
check "  ...rollerRemap on: helper started and reached the AudioManager (active)" "grep -q '\"status\":\"active\"' '$T/br'" "$T/br"
check "  ...with the default acceleration, medium, passed to the helper" "grep -q '\"acceleration\":\"medium\"' '$T/br' && grep -q 'listening (--accel medium --control-stdin)' '$T/br'" "$T/br"
check "  ...master off wrote the flag file, master on removed it" "grep -q 'flag after master off: .*hook-disabled' '$T/br' && grep -q 'flag after master on: none' '$T/br'" "$T/br"
check "  .../run left clean, nothing running" "grep -q 'left in /run: nothing' '$T/br' && ! ps | grep -v grep | grep -q -E 'automations.js|$T/helper'" "$T/br"
check "  ...the roller log beside the settings, with the helper's start and stop" "grep -q 'helper: starting (pid' $R/var/opt/automations/roller.log && grep -q 'helper: stopped (' $R/var/opt/automations/roller.log"
unset ROLLER_TEST_HELPER
vis uninstall
check "uninstall dry run: the roller log is named as the tool's own, not unexpected" "[ \$(rc) = 0 ] && grep -q 'beside its versions: /var/opt/automations/roller.log\$' '$T/out'" "$T/out"
vis uninstall --go
snap > "$T/send"
check "uninstall after both runs (settings.json and roller.log written by the backend): file list identical to the start" "[ \$(rc) = 0 ] && cmp -s '$T/send' '$T/s0'" "$T/out"
cmp -s "$T/send" "$T/s0" || { awk 'NR==FNR{a[$0];next} !($0 in a)' "$T/s0" "$T/send" | sed 's/^/     + /'; awk 'NR==FNR{a[$0];next} !($0 in a)' "$T/send" "$T/s0" | sed 's/^/     - /'; }

echo "$( [ $fail -eq 0 ] && echo PASSED || echo FAILED ): $((n-fail))/$n"
exit $fail
