// SPDX-License-Identifier: GPL-3.0-or-later
// press_test: the roller press's timing (src/press.h).
#include "press.h"

#include <cstdio>

static int g_fail = 0;
static void check(bool cond, const char *what) {
    printf("%s %s\n", cond ? "ok  " : "FAIL", what);
    if (!cond) ++g_fail;
}

int main() {
    using roller_remap::PressTimer;
    PressTimer p;
    check(!p.up(1000), "a 00 with no 01 before it (the value at subscribe) is no press");
    check(!p.held(1000), "  ...and the roller isn't held");

    p.down(1000);
    check(p.held(1100), "held after the 01");
    check(p.up(1150), "150 ms: a short press");
    check(!p.held(1150), "  ...no longer held");
    check(!p.up(1200), "a second 00 is no second press");

    p.down(2000);
    check(p.up(2729), "729 ms, the knob's limit: still short");
    p.down(3000);
    check(!p.up(3730), "730 ms: long, nothing");

    p.down(10000);
    check(p.held(14999), "held for 5 s at most");
    check(!p.held(15000), "  ...then the release counts as lost: the turns work again");
    check(!p.up(15001), "  ...and a late 00 is a long press");

    p.down(20000);
    p.down(60000);
    check(p.up(60100), "a lost release: the next press is timed from its own 01");

    p.down(70000);
    p.reset();
    check(!p.held(70010) && !p.up(70100), "reset forgets an open press");

    printf("%s: %d failure(s)\n", g_fail ? "FAILED" : "PASSED", g_fail);
    return g_fail ? 1 : 0;
}
