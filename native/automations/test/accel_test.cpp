// SPDX-License-Identifier: GPL-3.0-or-later
// accel_test: the roller's acceleration curve (src/accel.h), and a replay of the visit-4 fast spin.
#include <cstdio>
#include <cstdlib>
#include <vector>

#include "accel.h"

using roller_remap::Accel;
using roller_remap::Accelerator;

static int g_fail = 0, g_ok = 0;
#define CHECK(name, cond)                                         \
    do {                                                          \
        if (cond) { ++g_ok; std::printf("ok   %s\n", name); }     \
        else { ++g_fail; std::printf("FAIL %s\n", name); }        \
    } while (0)

struct Ev { long t; int clicks; };

static std::vector<int> run(Accel a, const std::vector<Ev> &evs) {
    Accelerator acc(a);
    std::vector<int> out;
    for (const Ev &e : evs) out.push_back(acc.steps(e.clicks, e.t));
    return out;
}
static int sum_abs(const std::vector<int> &v) { int s = 0; for (int x : v) s += std::abs(x); return s; }

// Visit 4, MARK 3 (helper running, no acceleration): the user's fast spin, every notification with clicks, as
// ms since the first and value - 0x7f (temp/visit4/roller-test.tsv in the workspace). 28 clicks in 7.7 s.
static const std::vector<Ev> kSpin = {
    {0, 2},     {41, 1},    {819, 1},   {1126, 2},  {1642, -1}, {2049, -1}, {2087, -2},
    {2344, -1}, {2642, -2}, {2885, -1}, {3278, -2}, {3346, -1}, {4506, 1},  {4687, 2},
    {5427, 1},  {5709, 1},  {5810, 2},  {5906, 1},  {6125, 1},  {7168, -1}, {7680, -1}};

int main() {
    const Accel levels[] = {Accel::Low, Accel::Medium};

    // names
    Accel a;
    CHECK("names parse back: off low medium", roller_remap::accel_parse("off", &a) && a == Accel::Off &&
          roller_remap::accel_parse("low", &a) && a == Accel::Low && roller_remap::accel_parse("medium", &a) &&
          a == Accel::Medium);
    CHECK("an unknown name is refused (high is gone)", !roller_remap::accel_parse("high", &a) &&
          !roller_remap::accel_parse("max", &a) && !roller_remap::accel_parse("", &a));
    {
        roller_remap::AccelCurve lo = roller_remap::accel_curve(Accel::Low), me = roller_remap::accel_curve(Accel::Medium);
        CHECK("medium is the curve picked on the car as Low at visit 5: x1 brisk, x2 fast, caps +3/-4, 6/s up",
              me.brisk_mult == 1 && me.fast_mult == 2 && me.cap_up == 3 && me.cap_down == 4 && me.up_bonus_per_s == 6);
        CHECK("low is gentler: caps +2/-3, 3/s up", lo.brisk_mult == 1 && lo.fast_mult == 2 && lo.cap_up == 2 &&
              lo.cap_down == 3 && lo.up_bonus_per_s == 3);
    }

    // slow single clicks: 1 step each, at every level (gaps of 300 ms and more, as on visit 4: 400-1000 ms)
    bool slow = true;
    for (Accel l : levels) {
        Accelerator acc(l);
        long t = 0;
        for (int i = 0; i < 10; ++i) { slow = slow && acc.steps(+1, t) == 1; t += 300 + 100 * (i % 7); }
        for (int i = 0; i < 10; ++i) { slow = slow && acc.steps(-1, t) == -1; t += 300 + 100 * (i % 7); }
    }
    CHECK("slow single clicks (>= 300 ms apart) are exactly 1 step at every level", slow);

    // the first notification after a pause is never accelerated, whatever its clicks
    bool first = true;
    for (Accel l : levels) {
        Accelerator acc(l);
        first = first && acc.steps(+2, 1000) == 2 && acc.steps(-3, 5000) == -3;
    }
    CHECK("first notification after a pause: its own clicks", first);

    // a fast spin is multiplied: back-to-back notifications (100 ms)
    {
        Accelerator m(Accel::Medium);
        int s0 = m.steps(+1, 0), s1 = m.steps(+1, 100), s2 = m.steps(+1, 200);
        CHECK("medium, +1 every 100 ms: 1, 2, 2", s0 == 1 && s1 == 2 && s2 == 2);
        Accelerator b(Accel::Medium);
        int b0 = b.steps(-1, 0), b1 = b.steps(-1, 200), b2 = b.steps(-1, 300);
        CHECK("medium: brisk stays x1, back-to-back x2", b0 == -1 && b1 == -1 && b2 == -2);
        Accelerator l(Accel::Low);
        int l0 = l.steps(+1, 0), l1 = l.steps(+1, 200), l2 = l.steps(+1, 300);
        CHECK("low: brisk stays x1, back-to-back x2", l0 == 1 && l1 == 1 && l2 == 2);
    }

    // caps per notification
    {
        bool caps = true;
        for (Accel l : levels) {
            roller_remap::AccelCurve c = roller_remap::accel_curve(l);
            Accelerator acc(l);
            long t = 0;
            acc.steps(+3, t);
            for (int i = 0; i < 5; ++i) { t += 100; caps = caps && acc.steps(+3, t) <= (c.cap_up > 3 ? c.cap_up : 3); }
            Accelerator d(l);
            t = 0;
            d.steps(-3, t);
            for (int i = 0; i < 20; ++i) { t += 100; caps = caps && d.steps(-3, t) >= -c.cap_down; }
        }
        CHECK("caps hold: up <= cap_up, down >= -cap_down, at every level", caps);
        Accelerator m(Accel::Medium);
        m.steps(+2, 0);
        CHECK("medium: +2 back to back is capped at +3", m.steps(+2, 100) == 3);
        Accelerator d(Accel::Medium);
        d.steps(-2, 0);
        CHECK("medium: -2 back to back is -4 (its cap)", d.steps(-2, 100) == -4);
        Accelerator lu(Accel::Low);
        lu.steps(+2, 0);
        CHECK("low: +2 back to back stays +2 (its cap)", lu.steps(+2, 100) == 2);
        Accelerator ld(Accel::Low);
        ld.steps(-2, 0);
        CHECK("low: -2 back to back is capped at -3", ld.steps(-2, 100) == -3);
        Accelerator big(Accel::Medium);
        big.steps(+5, 0);
        CHECK("never fewer steps than clicks: +5 above the cap stays +5", big.steps(+5, 100) == 5);
    }

    // the up budget: a long fast spin up gets at most up_bonus_per_s extra steps a second
    {
        bool budget = true;
        for (Accel l : levels) {
            roller_remap::AccelCurve c = roller_remap::accel_curve(l);
            Accelerator acc(l);
            long t = 0;
            int clicks = 0, steps = 0;
            for (int i = 0; i <= 50; ++i, t += 100) { steps += acc.steps(+1, t); clicks += 1; }  // 5 s
            // a full bucket at the start, then up_bonus_per_s per second for 5 s
            budget = budget && steps - clicks <= c.up_bonus_per_s * 6 && steps - clicks > 0;
        }
        CHECK("up budget: extra steps over a 5 s spin up <= up_bonus_per_s x (5 + 1 full bucket)", budget);
        Accelerator m(Accel::Medium);
        long t = 0;
        int extra = 0;
        for (int i = 0; i <= 50; ++i, t += 100) extra += m.steps(+1, t) - 1;
        CHECK("medium: 5 s of +1 every 100 ms adds 6 + 5 x 6 = 36 at most", extra <= 36 && extra >= 30);
        Accelerator lo(Accel::Low);
        t = 0;
        int lextra = 0;
        for (int i = 0; i <= 50; ++i, t += 100) lextra += lo.steps(+1, t) - 1;
        CHECK("low: 5 s of +1 every 100 ms adds 3 + 5 x 3 = 18 at most", lextra <= 18 && lextra >= 15);
        Accelerator dn(Accel::Medium);
        t = 0;
        int dsteps = 0;
        for (int i = 0; i <= 50; ++i, t += 100) dsteps += dn.steps(-2, t);
        CHECK("down has no budget: 5 s of -2 every 100 ms is -4 each after the first (medium)", dsteps == -2 - 50 * 4);
    }

    // a reversal resets
    {
        bool rev = true;
        for (Accel l : levels) {
            Accelerator acc(l);
            acc.steps(+1, 0);
            acc.steps(+1, 100);
            rev = rev && acc.steps(-1, 200) == -1 && acc.steps(+1, 300) == 1;
        }
        CHECK("a reversal resets: the first notification the other way is x1", rev);
        Accelerator m(Accel::Medium);
        m.steps(+1, 0);
        m.steps(+1, 100);
        m.steps(-1, 200);
        CHECK("  ...and the next one that way is accelerated again", m.steps(-1, 300) == -2);
    }

    // a pause resets
    {
        Accelerator m(Accel::Medium);
        m.steps(+1, 0);
        m.steps(+1, 100);
        CHECK("a pause of 300 ms resets to x1", m.steps(+1, 400) == 1);
    }

    // set() resets
    {
        Accelerator m(Accel::Medium);
        m.steps(+1, 0);
        m.set(Accel::Low);
        CHECK("changing the level resets the history", m.steps(+1, 100) == 1 && m.level() == Accel::Low);
    }

    // Off: exactly the clicks, whatever the timing (stage 1 as on visit 4)
    {
        bool off = true;
        Accelerator o(Accel::Off);
        long t = 0;
        for (int i = 0; i < 200; ++i) {
            int c = (i % 9) - 4;
            if (c == 0) c = 5;
            t += (i * 37) % 400;
            off = off && o.steps(c, t) == c;
        }
        CHECK("off: every notification gives exactly its clicks", off);
        CHECK("off: zero clicks give zero", o.steps(0, t + 1) == 0);
    }

    // replay of the visit-4 fast spin (MARK 3)
    {
        std::vector<int> off = run(Accel::Off, kSpin);
        bool same = true;
        for (size_t i = 0; i < kSpin.size(); ++i) same = same && off[i] == kSpin[i].clicks;
        CHECK("replay, off: exactly what the helper sent on visit 4 (21 notifications, 28 steps)", same && sum_abs(off) == 28);
        const std::vector<int> low = {2, 2, 1, 2, -1, -1, -3, -1, -2, -1, -2, -2, 1, 2, 1, 1, 2, 2, 1, -1, -1};
        const std::vector<int> med = {2, 2, 1, 2, -1, -1, -4, -1, -2, -1, -2, -2, 1, 2, 1, 1, 3, 2, 1, -1, -1};
        CHECK("replay, low: 32 steps", run(Accel::Low, kSpin) == low && sum_abs(low) == 32);
        CHECK("replay, medium: 34 steps (what Low gave before 2026-12-14)", run(Accel::Medium, kSpin) == med && sum_abs(med) == 34);
        bool slow_kept = true;
        for (Accel l : levels) {
            std::vector<int> m = run(l, kSpin);
            for (size_t i = 0; i < kSpin.size(); ++i) {
                long gap = i ? kSpin[i].t - kSpin[i - 1].t : 1000000;
                if (gap >= 300) slow_kept = slow_kept && m[i] == kSpin[i].clicks;
            }
        }
        CHECK("replay, low and medium: every notification 300 ms or more after the last keeps its clicks", slow_kept);
    }

    // double steps: 2 per click, and less acceleration on top
    {
        const Accel all[] = {Accel::Off, Accel::Low, Accel::Medium};
        bool slow2 = true, floor2 = true, less = true;
        for (Accel l : all) {
            Accelerator acc(l, true);
            long t = 0;
            for (int i = 0; i < 10; ++i, t += 300) slow2 = slow2 && acc.steps(+1, t) == 2;
            for (int i = 0; i < 10; ++i, t += 300) slow2 = slow2 && acc.steps(-1, t) == -2;
            Accelerator f(l, true);
            t = 0;
            for (int i = 0; i < 200; ++i, t += (i * 37) % 400) {
                const int c = (i % 9) - 4 ? (i % 9) - 4 : 5, s = f.steps(c, t);
                floor2 = floor2 && (s > 0) == (c > 0) && std::abs(s) >= 2 * std::abs(c) && std::abs(s) <= 3 * std::abs(c);
                if (l == Accel::Off) floor2 = floor2 && s == 2 * c;
            }
        }
        CHECK("double: a slow single click is exactly 2 steps at every level", slow2);
        CHECK("double: never under 2 nor over 3 steps per click; off is exactly 2", floor2);
        for (Accel l : levels) {
            const roller_remap::AccelCurve one = roller_remap::accel_curve(l), two = roller_remap::accel_curve(l, true);
            less = less && two.fast_mult * one.slow_mult < one.fast_mult * two.slow_mult && two.up_bonus_per_s < one.up_bonus_per_s;
            less = less && two.cap_up <= 4 && two.cap_down <= 7;
        }
        CHECK("double: low and medium multiply less, with a smaller up budget, capped within the knob's +4 / -7", less);
        Accelerator m(Accel::Medium, true), lo(Accel::Low, true);
        m.steps(-2, 0);
        lo.steps(-2, 0);
        CHECK("double: -2 back to back is -6 on medium, -4 on low", m.steps(-2, 100) == -6 && lo.steps(-2, 100) == -4);
        Accelerator r(Accel::Medium, true);
        r.steps(+1, 0);
        CHECK("double: fast is 3, a reversal resets to 2", r.steps(+1, 100) == 3 && r.steps(-1, 200) == -2);
        long t = 0;
        int me = 0, le = 0;
        Accelerator mu(Accel::Medium, true), lu(Accel::Low, true);
        for (int i = 0; i <= 50; ++i, t += 100) { me += mu.steps(+1, t) - 2; le += lu.steps(+1, t) - 2; }
        CHECK("double: 5 s of +1 every 100 ms adds at most 3 + 5 x 3 = 18 on medium, 2 + 5 x 2 = 12 on low",
              me <= 18 && me >= 15 && le <= 12 && le >= 10);
        int sums[3];
        for (int i = 0; i < 3; ++i) {
            Accelerator acc(all[i], true);
            sums[i] = 0;
            for (const Ev &e : kSpin) sums[i] += std::abs(acc.steps(e.clicks, e.t));
        }
        std::printf("     replay, double: off %d, low %d, medium %d steps\n", sums[0], sums[1], sums[2]);
        CHECK("replay, double: off 56, low 59, medium 61 steps", sums[0] == 56 && sums[1] == 59 && sums[2] == 61);
    }

    std::printf("%s: %d ok, %d failure(s)\n", g_fail ? "FAILED" : "PASSED", g_ok, g_fail);
    return g_fail ? 1 : 0;
}
