#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Runs make in the roller-remap build container (Ubuntu 18.04 amd64, the head unit's toolchain).
#   ./build.sh            build
#   ./build.sh test       build and run every test, then check-prebuilt
#   ./build.sh prebuilt   build, and copy the three programs to where the Store takes them from (committed):
#                         prebuilt/libroller-remap-hook.so, ../../tools/automations/prebuilt/roller-remap-helper and
#                         ../../tools/automations/prebuilt/easy-exit-helper, their sha256 in prebuilt/SHA256SUMS
#   ./build.sh check-prebuilt   a fresh build (an empty build folder in the container) must give exactly the committed
#                         bytes and SHA256SUMS; fails otherwise (run ./build.sh prebuilt and commit)
# CAR_LIBS: the folder with the car's libraries (default: temp/car-libs of the workspace three levels up,
#   i.e. luca-car-apps/temp/car-libs). TEST_TIMEOUT: seconds the whole make may take (default 600).
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
CAR_LIBS=${CAR_LIBS:-$HERE/../../../temp/car-libs}
[ -d "$CAR_LIBS" ] || { echo "build.sh: CAR_LIBS not found: $CAR_LIBS" >&2; exit 1; }
CAR_LIBS=$(cd "$CAR_LIBS" && pwd)
TEST_TIMEOUT=${TEST_TIMEOUT:-600}
IMAGE=roller-remap-build:$(cksum < "$HERE/docker/Dockerfile" | cut -d' ' -f1)
docker image inspect "$IMAGE" >/dev/null 2>&1 || docker build -q --platform linux/amd64 -t "$IMAGE" "$HERE/docker"
NAME=roller-remap-build-$$
# --init reaps and forwards signals; timeout -s KILL ends a hung test; the trap removes the container if the
# script itself is interrupted.
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT INT TERM
run() {
  docker run --rm --init --name "$NAME" --platform linux/amd64 -v "$HERE":/src -v "$CAR_LIBS":/car-libs:ro -w /src \
    "$IMAGE" timeout -s KILL "$TEST_TIMEOUT" "$@"
}
REPO=$(cd "$HERE/../.." && pwd)
HOOK=native/roller-remap/prebuilt/libroller-remap-hook.so
HELPER=tools/automations/prebuilt/roller-remap-helper
EE=tools/automations/prebuilt/easy-exit-helper
SUMS=native/roller-remap/prebuilt/SHA256SUMS

check_prebuilt() {
  # the build folder is a fresh one inside the container, so nothing in build/ can stand in for the sources
  fresh=$(run sh -c 'make -s B=/tmp/fresh /tmp/fresh/libroller-remap-hook.so /tmp/fresh/roller-remap-helper /tmp/fresh/easy-exit-helper >/dev/null &&
    sha256sum /tmp/fresh/libroller-remap-hook.so /tmp/fresh/roller-remap-helper /tmp/fresh/easy-exit-helper') || { echo "check-prebuilt: fresh build failed" >&2; return 1; }
  f_hook=$(echo "$fresh" | awk '/libroller-remap-hook/ {print $1}')
  f_helper=$(echo "$fresh" | awk '/roller-remap-helper/ {print $1}')
  f_ee=$(echo "$fresh" | awk '/easy-exit-helper/ {print $1}')
  c_hook=$(cd "$REPO" && shasum -a 256 "$HOOK" 2>/dev/null | cut -d' ' -f1)
  c_helper=$(cd "$REPO" && shasum -a 256 "$HELPER" 2>/dev/null | cut -d' ' -f1)
  c_ee=$(cd "$REPO" && shasum -a 256 "$EE" 2>/dev/null | cut -d' ' -f1)
  want=$(printf '%s  %s\n%s  %s\n%s  %s\n' "$f_hook" "$HOOK" "$f_helper" "$HELPER" "$f_ee" "$EE")
  ok=1
  [ "$f_hook" = "$c_hook" ] || { echo "check-prebuilt: $HOOK is not the fresh build ($c_hook, fresh $f_hook)" >&2; ok=0; }
  [ "$f_helper" = "$c_helper" ] || { echo "check-prebuilt: $HELPER is not the fresh build ($c_helper, fresh $f_helper)" >&2; ok=0; }
  [ "$f_ee" = "$c_ee" ] || { echo "check-prebuilt: $EE is not the fresh build ($c_ee, fresh $f_ee)" >&2; ok=0; }
  [ "$want" = "$(cat "$REPO/$SUMS" 2>/dev/null)" ] || { echo "check-prebuilt: $SUMS does not list the fresh build" >&2; ok=0; }
  if [ $ok = 1 ]; then echo "check-prebuilt: ok, the committed programs are a fresh build of these sources"; echo "$want"; return 0; fi
  echo "check-prebuilt: FAILED; run ./build.sh prebuilt and commit the results" >&2
  return 1
}

case "${1:-}" in
prebuilt)
  run make
  mkdir -p "$REPO/$(dirname "$HOOK")" "$REPO/$(dirname "$HELPER")"
  cp "$HERE/build/libroller-remap-hook.so" "$REPO/$HOOK"
  cp "$HERE/build/roller-remap-helper" "$REPO/$HELPER"
  cp "$HERE/build/easy-exit-helper" "$REPO/$EE"
  chmod 0755 "$REPO/$HOOK" "$REPO/$HELPER" "$REPO/$EE"
  (cd "$REPO" && shasum -a 256 "$HOOK" "$HELPER" "$EE") > "$REPO/$SUMS"
  cat "$REPO/$SUMS"
  check_prebuilt
  ;;
check-prebuilt)
  check_prebuilt
  ;;
test)
  run make test
  check_prebuilt
  ;;
*)
  run make "$@"
  ;;
esac
