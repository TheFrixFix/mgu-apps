#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Runs test/easy-exit/core-test.js, test/easy-exit/random-test.js and test/test.js on the head unit's Node (8.16.2) in
# Docker: node:8.16.2-slim, this folder mounted read-only at /tool (the tests write only to the container's /tmp).
# One container per suite, each with its own cap (about 2x the suite's time on Node 8: core 10 s, random 45 s
# over 6 workers; the process suite takes 25 s over 6 workers, and its cap leaves room for a serial run,
# AUTOMATIONS_TEST_JOBS=1). Stops at the first failing suite with its exit status. Its own last line is then enough
# alone (for a
# run cut with tail -1): "node8.sh: <suite> failed (exit <N>): <the suite's PASSED/FAILED line>", or, when a cap runs
# out, "node8.sh: TIMED OUT after <N> s in <suite>; its last line: <...>" and exit 124. Leaves no container behind.
# Arguments go to test/test.js. NODE8_CAP_CORE, NODE8_CAP_RANDOM and NODE8_CAP_PROCESS override the caps (seconds).
# AUTOMATIONS_TEST_JOBS goes into the containers (the worker count; 1 runs the tests one at a time).
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
NAME=
OUT=$(mktemp "${TMPDIR:-/tmp}/node8.XXXXXX")   # a suite's stdout (it still streams), and its exit status in $OUT.st
trap '[ -n "$NAME" ] && docker rm -f "$NAME" >/dev/null 2>&1; rm -f "$OUT" "$OUT.st"; exit 130' INT TERM
trap '[ -n "$NAME" ] && docker rm -f "$NAME" >/dev/null 2>&1; rm -f "$OUT" "$OUT.st"; true' EXIT

# suite <label> <cap seconds> <script> [args...]
suite() {
  label=$1 cap=$2
  shift 2
  NAME=automations-node8-$$-$label
  # coreutils timeout: TERM at the cap, KILL 5 s later; 124 (or 137 after the KILL) means the cap ran out.
  # -e with no value passes AUTOMATIONS_TEST_JOBS through only when it is set here (=1: the serial switch)
  { docker run --rm --init --name "$NAME" -e AUTOMATIONS_TEST_JOBS -v "$HERE":/tool:ro -w /tool node:8.16.2-slim \
      timeout -k 5 "$cap" node "$@"; echo $? > "$OUT.st"; } | tee "$OUT"
  status=$(cat "$OUT.st")
  docker rm -f "$NAME" >/dev/null 2>&1
  NAME=
  last=$(grep . "$OUT" | tail -n 1)
  case $status in
    0) ;;
    124|137) echo "node8.sh: TIMED OUT after $cap s in $label; its last line: ${last:-none}" >&2; exit 124 ;;
    *) summary=$(grep -E '^(PASSED|FAILED)' "$OUT" | tail -n 1)
       echo "node8.sh: $label failed (exit $status): ${summary:-${last:-no output}}" >&2; exit "$status" ;;
  esac
}

suite core "${NODE8_CAP_CORE:-30}" test/easy-exit/core-test.js
suite random "${NODE8_CAP_RANDOM:-100}" test/easy-exit/random-test.js
suite process "${NODE8_CAP_PROCESS:-400}" test/test.js "$@"
echo "node8.sh: all three suites passed"
