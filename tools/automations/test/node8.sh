#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Runs test/easy-exit/core-test.js, test/easy-exit/random-test.js and test/test.js on the head unit's Node (8.16.2) in Docker: node:8.16.2-slim, this folder mounted
# read-only at /tool (the tests write only to the container's /tmp). Ends after 300 s whatever happens, and
# leaves no container behind.
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
NAME=automations-node8-$$
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT INT TERM
docker run --rm --init --name "$NAME" -v "$HERE":/tool:ro -w /tool node:8.16.2-slim \
  timeout -s KILL 300 sh -c 'node test/easy-exit/core-test.js && node test/easy-exit/random-test.js && node test/test.js "$@"' sh "$@"
