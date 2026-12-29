// SPDX-License-Identifier: GPL-3.0-or-later
// guard_test: the plausibility guard on the roller's turns (src/guard.h), and replays of real fast spins.
#include <cstdio>
#include <vector>

#include "guard.h"

using roller_remap::GuardedTurn;
using roller_remap::LogGate;
using roller_remap::TurnGuard;
using roller_remap::TurnVerdict;

static int g_fail = 0, g_ok = 0;
#define CHECK(name, cond)                                         \
    do {                                                          \
        if (cond) { ++g_ok; std::printf("ok   %s\n", name); }     \
        else { ++g_fail; std::printf("FAIL %s\n", name); }        \
    } while (0)

struct Ev { long t; int clicks; };

// The clicks passed on for each notification, and how many were not Ok.
static std::vector<int> run(const std::vector<Ev> &evs, int *not_ok = nullptr) {
    TurnGuard g;
    std::vector<int> out;
    int bad = 0;
    for (const Ev &e : evs) {
        const GuardedTurn r = g.check(e.clicks, e.t);
        out.push_back(r.clicks);
        if (r.verdict != TurnVerdict::Ok) ++bad;
    }
    if (not_ok) *not_ok = bad;
    return out;
}
static std::vector<int> clicks_of(const std::vector<Ev> &evs) {
    std::vector<int> v;
    for (const Ev &e : evs) v.push_back(e.clicks);
    return v;
}

// Visit 4, MARK 3: the user's fast spin, ms since the first notification with clicks, value - 0x7f.
static const std::vector<Ev> kSpin4 = {
    {0, 2},     {41, 1},    {819, 1},   {1126, 2},  {1642, -1}, {2049, -1}, {2087, -2},
    {2344, -1}, {2642, -2}, {2885, -1}, {3278, -2}, {3346, -1}, {4506, 1},  {4687, 2},
    {5427, 1},  {5709, 1},  {5810, 2},  {5906, 1},  {6125, 1},  {7168, -1}, {7680, -1}};

// Visit 5 (temp/visit5/roller-store.tsv in the workspace): 16 s of the fastest turning recorded, up and down;
// 16 clicks up within one second from 0 ms.
static const std::vector<Ev> kSpin5 = {
    {0, 2},      {79, 3},     {173, 2},    {714, 2},    {746, 5},    {841, 2},    {1118, 4},   {1216, 2},
    {1332, 1},   {1738, -3},  {1816, -2},  {2115, -1},  {2214, -4},  {2438, -1},  {2537, -2},  {2849, -2},
    {2938, -6},  {3274, -2},  {3369, -3},  {3468, -2},  {3889, 3},   {3930, 2},   {4117, 1},   {4215, 2},
    {4913, 2},   {4939, 3},   {5037, 1},   {5425, 1},   {5834, -3},  {5895, -1},  {6149, -3},  {6245, -4},
    {6346, -2},  {6858, -3},  {7018, -2},  {7234, 2},   {8087, 2},   {8436, 1},   {8539, 3},   {8635, 1},
    {8930, 2},   {9216, 2},   {9575, 1},   {9675, 2},   {9948, 4},   {10036, 1},  {10545, -1}, {10568, -4},
    {10667, -2}, {10894, -4}, {10998, -3}, {11096, -1}, {11297, -2}, {11396, -4}, {11671, -3}, {11974, 3},
    {12069, 2},  {12169, 1},  {12572, 2},  {12780, 4},  {13409, 1},  {13720, 2},  {13756, 1},  {14336, 1},
    {14347, 3},  {14456, 4},  {15050, 1},  {15078, 2},  {15873, 2},  {15916, 3}};

int main() {
    // single notifications
    {
        int bad = 0;
        CHECK("small turns pass unchanged: +1, -1, +6, -6, +10, -10",
              run({{0, 1}, {500, -1}, {1000, 6}, {1500, -6}, {3000, 10}, {4000, -10}}, &bad) ==
                  std::vector<int>({1, -1, 6, -6, 10, -10}) && bad == 0);
    }
    {
        TurnGuard g;
        GuardedTurn r = g.check(128, 0);  // 0xff
        CHECK("0xff (+128 clicks) is ignored as implausible", r.clicks == 0 && r.verdict == TurnVerdict::Implausible);
        r = g.check(-127, 100);  // 0x00
        CHECK("0x00 (-127 clicks) is ignored as implausible", r.clicks == 0 && r.verdict == TurnVerdict::Implausible);
        r = g.check(11, 200);
        CHECK("+11 is ignored as implausible", r.clicks == 0 && r.verdict == TurnVerdict::Implausible);
        r = g.check(-11, 300);
        CHECK("-11 is ignored as implausible", r.clicks == 0 && r.verdict == TurnVerdict::Implausible);
        r = g.check(1, 400);
        CHECK("  ...and costs nothing: the next small turn passes", r.clicks == 1 && r.verdict == TurnVerdict::Ok);
    }

    // the upward burst limit: 12 clicks at once, 20 a second after
    {
        TurnGuard g;
        const GuardedTurn a = g.check(6, 0), b = g.check(6, 0), c = g.check(6, 0);
        CHECK("three +6 at once: 6, 6, then 0 (limited)",
              a.clicks == 6 && b.clicks == 6 && c.clicks == 0 && c.verdict == TurnVerdict::Limited);
        const GuardedTurn d = g.check(6, 100);
        CHECK("100 ms later, 2 clicks back: +6 gives 2 (limited)", d.clicks == 2 && d.verdict == TurnVerdict::Limited);
        const GuardedTurn e = g.check(6, 400);
        CHECK("300 ms later, 6 back: +6 passes", e.clicks == 6 && e.verdict == TurnVerdict::Ok);
        const GuardedTurn f = g.check(-6, 400);
        CHECK("  ...and down is never limited", f.clicks == -6 && f.verdict == TurnVerdict::Ok);
    }
    {
        TurnGuard g;
        int down = 0;
        for (int i = 0; i < 30; ++i) down += g.check(-6, 0).clicks;
        CHECK("thirty -6 at once all pass (down is safe)", down == -180);
        CHECK("  ...and leave the up budget whole: +6, +6 at once pass", g.check(6, 0).clicks == 6 && g.check(6, 0).clicks == 6);
    }
    {
        TurnGuard g;
        int up = 0;
        for (int i = 0; i < 40; ++i) up += g.check(1, i).clicks;  // a queued burst, 1 ms apart
        CHECK("forty +1 a millisecond apart: 12 pass (the burst), not 40", up == 12);
        for (int t = 1000; t < 11000; t += 100) up += g.check(6, t).clicks;
        CHECK("then +6 every 100 ms for 10 s: 20 a second pass, not 60", up >= 12 + 195 && up <= 12 + 212);
    }

    // real fast spins pass untouched
    {
        int bad = 0;
        CHECK("visit 4's fast spin passes untouched", run(kSpin4, &bad) == clicks_of(kSpin4) && bad == 0);
        CHECK("visit 5's 16 s of the fastest turning recorded passes untouched",
              run(kSpin5, &bad) == clicks_of(kSpin5) && bad == 0);
    }

    // at most one log line a second for the guard, with a count of the ones left out
    {
        LogGate gate;
        int left_out = -1;
        CHECK("the first line is logged, none left out", gate.allow(0, &left_out) && left_out == 0);
        CHECK("another within the second is not", !gate.allow(500, &left_out) && !gate.allow(999, &left_out));
        CHECK("a second later one is, with 2 left out", gate.allow(1000, &left_out) && left_out == 2);
        CHECK("  ...and the count starts again", gate.allow(2500, &left_out) && left_out == 0);
    }

    std::printf("%s: %d ok, %d failed\n", g_fail ? "FAILED" : "PASSED", g_ok, g_fail);
    return g_fail ? 1 : 0;
}
