#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Runs test/easy-exit/core-test.js, test/easy-exit/random-test.js and test/test.js on the head unit's Node (8.16.2) in
# Docker: node:8.16.2-slim, this folder mounted read-only at /tool (the tests write only to the container's /tmp).
# One container per suite, each with its own cap (about 2x the suite's time on Node 8: core 10 s, random 246 s,
# process 185 s). When a cap runs out it prints "node8.sh: TIMED OUT after <N> s in <suite>" and exits 124. Stops at
# the first failing suite with its exit status. Leaves no container behind. Arguments go to test/test.js.
# NODE8_CAP_CORE, NODE8_CAP_RANDOM and NODE8_CAP_PROCESS override the caps (seconds).
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
NAME=
trap '[ -n "$NAME" ] && docker rm -f "$NAME" >/dev/null 2>&1; exit 130' INT TERM
trap '[ -n "$NAME" ] && docker rm -f "$NAME" >/dev/null 2>&1; true' EXIT

# suite <label> <cap seconds> <script> [args...]
suite() {
  label=$1 cap=$2
  shift 2
  NAME=automations-node8-$$-$label
  # coreutils timeout: TERM at the cap, KILL 5 s later; 124 (or 137 after the KILL) means the cap ran out.
  docker run --rm --init --name "$NAME" -v "$HERE":/tool:ro -w /tool node:8.16.2-slim \
    timeout -k 5 "$cap" node "$@"
  status=$?
  docker rm -f "$NAME" >/dev/null 2>&1
  NAME=
  case $status in
    0) ;;
    124|137) echo "node8.sh: TIMED OUT after $cap s in $label" >&2; exit 124 ;;
    *) echo "node8.sh: $label failed (exit $status)" >&2; exit "$status" ;;
  esac
}

suite core "${NODE8_CAP_CORE:-30}" test/easy-exit/core-test.js
suite random "${NODE8_CAP_RANDOM:-500}" test/easy-exit/random-test.js
suite process "${NODE8_CAP_PROCESS:-400}" test/test.js "$@"
echo "node8.sh: all three suites passed"
