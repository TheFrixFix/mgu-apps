#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Runs test/install_test.sh in a container as the head unit would run the hand install: Node 8.16.2 (node:8.16.2-slim)
# with BusyBox 1.27.2's applets first on PATH. Builds out/automations-visit.js first (on the Mac), the image when
# missing; 300 s limit, --rm, the container removed if interrupted. The tool folder is mounted read-only.
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
TOOL=$(cd "$HERE/.." && pwd)
node "$HERE/bundle.js" > /dev/null
IMAGE=automations-visit-test:$(cksum < "$HERE/test/Dockerfile" | cut -d' ' -f1)
docker image inspect "$IMAGE" >/dev/null 2>&1 || docker build -q -t "$IMAGE" "$HERE/test" >/dev/null
NAME=automations-visit-test-$$
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT INT TERM
docker run --rm --init --name "$NAME" -v "$TOOL":/tool:ro "$IMAGE" timeout -s KILL 300 /bin/busybox sh /tool/visit/test/install_test.sh
