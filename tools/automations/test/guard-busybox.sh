#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Runs test/guard_test.sh under BusyBox 1.27 (the head unit's userland) in Docker; 60 s limit, --rm.
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
NAME=automations-guard-$$
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT INT TERM
docker run --rm --name "$NAME" -v "$HERE":/tool:ro busybox:1.27.2 timeout -s KILL -t 60 sh /tool/test/guard_test.sh
