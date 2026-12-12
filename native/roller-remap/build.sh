#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Runs make in the roller-remap build container (Ubuntu 18.04 amd64, the head unit's toolchain).
#   ./build.sh            build
#   ./build.sh test       build and run every test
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
docker run --rm --init --name "$NAME" --platform linux/amd64 -v "$HERE":/src -v "$CAR_LIBS":/car-libs:ro -w /src \
  "$IMAGE" timeout -s KILL "$TEST_TIMEOUT" make "$@"
