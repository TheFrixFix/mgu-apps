// SPDX-License-Identifier: GPL-3.0-or-later
// accel_test: the roller's step modes (src/accel.h), and a replay of the visit-4 fast spin.
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>

#include "accel.h"

using roller_remap::Accel;
using roller_remap::AccelCurve;
using roller_remap::StepMode;
using roller_remap::Stepper;

static int g_fail = 0, g_ok = 0;
#define CHECK(name, cond)                                         \
    do {                                                          \
        if (cond) { ++g_ok; std::printf("ok   %s\n", name); }     \
        else { ++g_fail; std::printf("FAIL %s\n", name); }        \
    } while (0)

struct Ev { long t; int clicks; };

static std::vector<int> run(StepMode m, const std::vector<Ev> &evs) {
    Stepper s(m);
    std::vector<int> out;
    for (const Ev &e : evs) out.push_back(s.steps(e.clicks, e.t));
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
    const StepMode all_modes[] = {StepMode::One,      StepMode::OneLow,    StepMode::OneMedium,
                                  StepMode::Two,      StepMode::TwoAccel, StepMode::Button250,
                                  StepMode::Button400, StepMode::Button600, StepMode::OneHalf};
    const char *all_names[] = {"1", "1-low", "1-medium", "2", "2-accel",
                               "button-250", "button-400", "button-600", "1.5"};
    const StepMode one_modes[] = {StepMode::One, StepMode::OneLow, StepMode::OneMedium};
    const StepMode two_modes[] = {StepMode::Two, StepMode::TwoAccel};
    const StepMode acc_modes[] = {StepMode::OneLow, StepMode::OneMedium};
    const Accel acc_levels[] = {Accel::Low, Accel::Medium};

    // names
    bool names_ok = true;
    for (size_t i = 0; i < sizeof all_modes / sizeof all_modes[0]; ++i) {
        StepMode parsed = StepMode::One;
        names_ok = names_ok && strcmp(roller_remap::step_mode_name(all_modes[i]), all_names[i]) == 0;
        names_ok = names_ok && roller_remap::step_mode_parse(all_names[i], &parsed) && parsed == all_modes[i];
        names_ok = names_ok && strcmp(roller_remap::step_mode_name(parsed), all_names[i]) == 0;
    }
    CHECK("names parse back and round-trip for all nine modes", names_ok);
    StepMode bad;
    CHECK("bad mode names are refused",
          !roller_remap::step_mode_parse("", &bad) && !roller_remap::step_mode_parse("off", &bad) &&
          !roller_remap::step_mode_parse("low", &bad) && !roller_remap::step_mode_parse("medium", &bad) &&
          !roller_remap::step_mode_parse("max", &bad) && !roller_remap::step_mode_parse("high", &bad) &&
          !roller_remap::step_mode_parse("button-300", &bad) && !roller_remap::step_mode_parse("1.0", &bad) &&
          !roller_remap::step_mode_parse("1.50", &bad) && !roller_remap::step_mode_parse("steps 1", &bad));

    // curves
    {
        AccelCurve lo = roller_remap::accel_curve(Accel::Low), me = roller_remap::accel_curve(Accel::Medium);
        CHECK("medium is the curve picked on the car as Low at visit 5: x1 brisk, x2 fast, caps +3/-4, 6/s up",
              me.brisk_mult == 1 && me.fast_mult == 2 && me.cap_up == 3 && me.cap_down == 4 && me.up_bonus_per_s == 6);
        CHECK("low is gentler: caps +2/-3, 3/s up",
              lo.brisk_mult == 1 && lo.fast_mult == 2 && lo.cap_up == 2 && lo.cap_down == 3 && lo.up_bonus_per_s == 3);
        AccelCurve two = roller_remap::accel_curve(Accel::Off, true);
        CHECK("2 is flat: 2 steps per click, no cap or budget",
              two.slow_mult == 2 && two.brisk_mult == 2 && two.fast_mult == 2 && two.cap_up == 0 &&
              two.cap_down == 0 && two.up_bonus_per_s == 0);
        AccelCurve two_accel = roller_remap::accel_curve(Accel::Low, true);
        CHECK("2-accel is the low double curve: {2, 2, 3, 3, 4, 2}",
              two_accel.slow_mult == 2 && two_accel.brisk_mult == 2 && two_accel.fast_mult == 3 &&
              two_accel.cap_up == 3 && two_accel.cap_down == 4 && two_accel.up_bonus_per_s == 2);
    }

    // slow single clicks: 1 step each in the 1-step modes, 2 in the 2-step modes (gaps >= 300 ms)
    bool slow1 = true, slow2 = true;
    for (StepMode m : one_modes) {
        Stepper s(m);
        long t = 0;
        for (int i = 0; i < 10; ++i) { slow1 = slow1 && s.steps(+1, t) == 1; t += 300 + 100 * (i % 7); }
        for (int i = 0; i < 10; ++i) { slow1 = slow1 && s.steps(-1, t) == -1; t += 300 + 100 * (i % 7); }
    }
    for (StepMode m : two_modes) {
        Stepper s(m);
        long t = 0;
        for (int i = 0; i < 10; ++i) { slow2 = slow2 && s.steps(+1, t) == 2; t += 300 + 100 * (i % 7); }
        for (int i = 0; i < 10; ++i) { slow2 = slow2 && s.steps(-1, t) == -2; t += 300 + 100 * (i % 7); }
    }
    CHECK("slow single clicks (>= 300 ms apart): 1 step in 1/1-low/1-medium", slow1);
    CHECK("slow single clicks (>= 300 ms apart): 2 steps in 2/2-accel", slow2);

    // the first notification after a pause is never accelerated, whatever its clicks
    bool first1 = true, first2 = true;
    for (StepMode m : one_modes) {
        Stepper s(m);
        first1 = first1 && s.steps(+2, 1000) == 2 && s.steps(-3, 5000) == -3;
    }
    for (StepMode m : two_modes) {
        Stepper s(m);
        first2 = first2 && s.steps(+2, 1000) == 4 && s.steps(-3, 5000) == -6;
    }
    CHECK("first notification after a pause: its own clicks (1 or 2 per click)", first1 && first2);

    // a fast spin is multiplied: back-to-back notifications (100 ms)
    {
        Stepper m(StepMode::OneMedium);
        int s0 = m.steps(+1, 0), s1 = m.steps(+1, 100), s2 = m.steps(+1, 200);
        CHECK("1-medium, +1 every 100 ms: 1, 2, 2", s0 == 1 && s1 == 2 && s2 == 2);
        Stepper b(StepMode::OneMedium);
        int b0 = b.steps(-1, 0), b1 = b.steps(-1, 200), b2 = b.steps(-1, 300);
        CHECK("1-medium: brisk stays x1, back-to-back x2", b0 == -1 && b1 == -1 && b2 == -2);
        Stepper l(StepMode::OneLow);
        int l0 = l.steps(+1, 0), l1 = l.steps(+1, 200), l2 = l.steps(+1, 300);
        CHECK("1-low: brisk stays x1, back-to-back x2", l0 == 1 && l1 == 1 && l2 == 2);
    }

    // caps per notification
    {
        bool caps = true;
        for (size_t i = 0; i < sizeof acc_modes / sizeof acc_modes[0]; ++i) {
            AccelCurve c = roller_remap::accel_curve(acc_levels[i]);
            Stepper acc(acc_modes[i]);
            long t = 0;
            acc.steps(+3, t);
            for (int k = 0; k < 5; ++k) {
                t += 100;
                caps = caps && acc.steps(+3, t) <= (c.cap_up > 3 ? c.cap_up : 3);
            }
            Stepper d(acc_modes[i]);
            t = 0;
            d.steps(-3, t);
            for (int k = 0; k < 20; ++k) { t += 100; caps = caps && d.steps(-3, t) >= -c.cap_down; }
        }
        CHECK("caps hold: up <= cap_up, down >= -cap_down, in low and medium", caps);
        Stepper m(StepMode::OneMedium);
        m.steps(+2, 0);
        CHECK("1-medium: +2 back to back is capped at +3", m.steps(+2, 100) == 3);
        Stepper d(StepMode::OneMedium);
        d.steps(-2, 0);
        CHECK("1-medium: -2 back to back is -4 (its cap)", d.steps(-2, 100) == -4);
        Stepper lu(StepMode::OneLow);
        lu.steps(+2, 0);
        CHECK("1-low: +2 back to back stays +2 (its cap)", lu.steps(+2, 100) == 2);
        Stepper ld(StepMode::OneLow);
        ld.steps(-2, 0);
        CHECK("1-low: -2 back to back is capped at -3", ld.steps(-2, 100) == -3);
        Stepper big(StepMode::OneMedium);
        big.steps(+5, 0);
        CHECK("1-medium: never fewer steps than clicks: +5 above the cap stays +5", big.steps(+5, 100) == 5);
        Stepper ta(StepMode::TwoAccel);
        ta.steps(-2, 0);
        CHECK("2-accel: -2 back to back is -4 (its cap)", ta.steps(-2, 100) == -4);
        Stepper tu(StepMode::TwoAccel);
        tu.steps(+1, 0);
        CHECK("2-accel: a fast click is 3 steps", tu.steps(+1, 100) == 3);
    }

    // the up budget: a long fast spin up gets at most up_bonus_per_s extra steps a second
    {
        bool budget = true;
        for (size_t i = 0; i < sizeof acc_modes / sizeof acc_modes[0]; ++i) {
            AccelCurve c = roller_remap::accel_curve(acc_levels[i]);
            Stepper acc(acc_modes[i]);
            long t = 0;
            int clicks = 0, steps = 0;
            for (int k = 0; k <= 50; ++k, t += 100) { steps += acc.steps(+1, t); clicks += 1; }  // 5 s
            // a full bucket at the start, then up_bonus_per_s per second for 5 s
            budget = budget && steps - clicks <= c.up_bonus_per_s * 6 && steps - clicks > 0;
        }
        CHECK("up budget: extra steps over a 5 s spin up <= up_bonus_per_s x (5 + 1 full bucket)", budget);
        Stepper m(StepMode::OneMedium);
        long t = 0;
        int extra = 0;
        for (int i = 0; i <= 50; ++i, t += 100) extra += m.steps(+1, t) - 1;
        CHECK("1-medium: 5 s of +1 every 100 ms adds 6 + 5 x 6 = 36 at most", extra <= 36 && extra >= 30);
        Stepper lo(StepMode::OneLow);
        t = 0;
        int lextra = 0;
        for (int i = 0; i <= 50; ++i, t += 100) lextra += lo.steps(+1, t) - 1;
        CHECK("1-low: 5 s of +1 every 100 ms adds 3 + 5 x 3 = 18 at most", lextra <= 18 && lextra >= 15);
        Stepper dn(StepMode::OneMedium);
        t = 0;
        int dsteps = 0;
        for (int i = 0; i <= 50; ++i, t += 100) dsteps += dn.steps(-2, t);
        CHECK("down has no budget: 5 s of -2 every 100 ms is -4 each after the first (1-medium)",
              dsteps == -2 - 50 * 4);
        Stepper ta(StepMode::TwoAccel);
        t = 0;
        int taextra = 0;
        for (int i = 0; i <= 50; ++i, t += 100) taextra += ta.steps(+1, t) - 2;
        CHECK("2-accel: 5 s of +1 every 100 ms adds 2 + 5 x 2 = 12 at most", taextra <= 12 && taextra >= 10);
    }

    // a reversal resets
    {
        bool rev = true;
        for (StepMode m : acc_modes) {
            Stepper acc(m);
            acc.steps(+1, 0);
            acc.steps(+1, 100);
            rev = rev && acc.steps(-1, 200) == -1 && acc.steps(+1, 300) == 1;
        }
        CHECK("a reversal resets: the first notification the other way is x1", rev);
        Stepper m(StepMode::OneMedium);
        m.steps(+1, 0);
        m.steps(+1, 100);
        m.steps(-1, 200);
        CHECK("  ...and the next one that way is accelerated again", m.steps(-1, 300) == -2);
        Stepper ta(StepMode::TwoAccel);
        ta.steps(+1, 0);
        ta.steps(+1, 100);
        CHECK("2-accel: a reversal resets to 2 steps, the next back-to-back is 3",
              ta.steps(-1, 200) == -2 && ta.steps(-1, 300) == -3);
    }

    // a pause resets
    {
        Stepper m(StepMode::OneMedium);
        m.steps(+1, 0);
        m.steps(+1, 100);
        CHECK("a pause of 300 ms resets to x1", m.steps(+1, 400) == 1);
        Stepper ta(StepMode::TwoAccel);
        ta.steps(+1, 0);
        ta.steps(+1, 100);
        CHECK("a pause of 300 ms resets 2-accel to 2 steps", ta.steps(+1, 400) == 2);
    }

    // set() resets
    {
        Stepper m(StepMode::OneMedium);
        m.steps(+1, 0);
        m.set(StepMode::OneLow);
        CHECK("changing the mode resets the history",
              m.steps(+1, 100) == 1 && m.mode() == StepMode::OneLow);
        Stepper b(StepMode::Button400);
        b.steps(+1, 0);
        CHECK("button-400: a quick second click is 2 steps", b.steps(+1, 100) == 2);
        b.set(StepMode::Button400);
        CHECK("set() resets the button-like history: the next click is alone again", b.steps(+1, 200) == 1);
        Stepper h(StepMode::OneHalf);
        h.steps(+1, 0);
        CHECK("1.5: the next click is 2 steps", h.steps(+1, 100) == 2);
        h.set(StepMode::OneHalf);
        CHECK("set() resets the 1.5 alternation: the next click is 1", h.steps(+1, 200) == 1);
    }

    // 1: exactly the clicks, whatever the timing (stage 1 as on visit 4)
    {
        bool off = true;
        Stepper o(StepMode::One);
        long t = 0;
        for (int i = 0; i < 200; ++i) {
            int c = (i % 9) - 4;
            if (c == 0) c = 5;
            t += (i * 37) % 400;
            off = off && o.steps(c, t) == c;
        }
        CHECK("1: every notification gives exactly its clicks", off);
        CHECK("1: zero clicks give zero", o.steps(0, t + 1) == 0);
    }

    // 2: twice the clicks, flat, whatever the timing
    {
        bool two = true;
        Stepper o(StepMode::Two);
        long t = 0;
        for (int i = 0; i < 200; ++i) {
            int c = (i % 9) - 4;
            if (c == 0) c = 5;
            t += (i * 37) % 400;
            two = two && o.steps(c, t) == 2 * c;
        }
        CHECK("2: every notification gives exactly twice its clicks", two);
        CHECK("2: zero clicks give zero", o.steps(0, t + 1) == 0);
        Stepper s(StepMode::Two);
        CHECK("2: 1, 1 and 2 clicks back to back give 2, 2, 4",
              s.steps(1, 0) == 2 && s.steps(1, 100) == 2 && s.steps(2, 200) == 4);
    }

    // replay of the visit-4 fast spin (MARK 3)
    {
        std::vector<int> off = run(StepMode::One, kSpin);
        bool same = true;
        for (size_t i = 0; i < kSpin.size(); ++i) same = same && off[i] == kSpin[i].clicks;
        CHECK("replay, 1: exactly what the helper sent on visit 4 (21 notifications, 28 steps)",
              same && sum_abs(off) == 28);
        const std::vector<int> low = {2, 2, 1, 2, -1, -1, -3, -1, -2, -1, -2, -2, 1, 2, 1, 1, 2, 2, 1, -1, -1};
        const std::vector<int> med = {2, 2, 1, 2, -1, -1, -4, -1, -2, -1, -2, -2, 1, 2, 1, 1, 3, 2, 1, -1, -1};
        CHECK("replay, 1-low: 32 steps", run(StepMode::OneLow, kSpin) == low && sum_abs(low) == 32);
        CHECK("replay, 1-medium: 34 steps (what Low gave before 2026-12-14)",
              run(StepMode::OneMedium, kSpin) == med && sum_abs(med) == 34);
        bool slow_kept = true;
        for (StepMode m : acc_modes) {
            std::vector<int> v = run(m, kSpin);
            for (size_t i = 0; i < kSpin.size(); ++i) {
                long gap = i ? kSpin[i].t - kSpin[i - 1].t : 1000000;
                if (gap >= 300) slow_kept = slow_kept && v[i] == kSpin[i].clicks;
            }
        }
        CHECK("replay, 1-low and 1-medium: every notification 300 ms or more after the last keeps its clicks",
              slow_kept);
        std::vector<int> two = run(StepMode::Two, kSpin);
        bool same2 = true;
        for (size_t i = 0; i < kSpin.size(); ++i) same2 = same2 && two[i] == 2 * kSpin[i].clicks;
        CHECK("replay, 2: twice the clicks (56 steps)", same2 && sum_abs(two) == 56);
        CHECK("replay, 2-accel: 59 steps", sum_abs(run(StepMode::TwoAccel, kSpin)) == 59);
    }

    // button-like modes: threshold by gap, first click, reversal, multi-click, no caps
    {
        const StepMode button_modes[] = {StepMode::Button250, StepMode::Button400, StepMode::Button600};
        const long thresholds[] = {250, 400, 600};
        bool first = true, just_below = true, at_threshold = true, multi = true, rev = true;
        bool negative = true, zero = true;
        for (size_t i = 0; i < sizeof button_modes / sizeof button_modes[0]; ++i) {
            const StepMode m = button_modes[i];
            const long T = thresholds[i];
            {
                Stepper s(m);
                first = first && s.steps(1, 0) == 1;
            }
            {
                Stepper s(m);
                s.steps(1, 0);
                just_below = just_below && s.steps(1, T - 1) == 2;
            }
            {
                Stepper s(m);
                s.steps(1, 0);
                at_threshold = at_threshold && s.steps(1, T) == 1;
            }
            {
                Stepper s(m);
                multi = multi && s.steps(3, 0) == 5;
            }
            {
                Stepper s(m);
                s.steps(1, 0);
                multi = multi && s.steps(3, T - 1) == 6;
            }
            {
                Stepper s(m);
                s.steps(1, 0);
                multi = multi && s.steps(3, T) == 5;
            }
            {
                Stepper s(m);
                s.steps(1, 0);
                multi = multi && s.steps(5, 1) == 10;  // no caps
            }
            {
                Stepper s(m);
                rev = rev && s.steps(1, 0) == 1 && s.steps(-1, 1) == -1 && s.steps(1, 2) == 1;
            }
            {
                Stepper s(m);
                negative = negative && s.steps(-3, 0) == -5 && s.steps(-3, 1) == -6;
            }
            {
                Stepper s(m);
                s.steps(1, 0);
                zero = zero && s.steps(0, T) == 0 && s.steps(1, T) == 1;
            }
        }
        CHECK("button-like: first click is 1 step", first);
        CHECK("button-like: same direction just below T continues at 2 steps", just_below);
        CHECK("button-like: same direction at T is on its own again (1 step)", at_threshold);
        CHECK("button-like: multi-click notification gives 1 for its first click when alone, else 2 each, no caps",
              multi);
        CHECK("button-like: a reversal starts again on its own", rev);
        CHECK("button-like: negative clicks carry the sign", negative);
        CHECK("button-like: zero clicks give zero and record nothing", zero);
    }
    {
        Stepper s(StepMode::Button400);
        bool ok = s.steps(1, 0) == 1 && s.steps(1, 300) == 2 && s.steps(1, 1000) == 1 &&
                  s.steps(3, 1100) == 6 && s.steps(-1, 1200) == -1 && s.steps(2, 5000) == 3;
        CHECK("button-400 example: +1@0=1, +1@300=2, +1@1000=1, +3@1100=6, -1@1200=-1, +2@5000=3", ok);
    }

    // 1.5: alternating 1, 2, 1, 2 steps
    {
        Stepper s(StepMode::OneHalf);
        bool ok = s.steps(1, 0) == 1 && s.steps(1, 100) == 2 && s.steps(1, 200) == 1 &&
                  s.steps(2, 300) == 3 && s.steps(1, 700) == 1 &&
                  s.steps(-1, 800) == -1 && s.steps(-3, 900) == -5;
        CHECK("1.5 example: +1@0=1, +1@100=2, +1@200=1, +2@300=3, +1@700=1, -1@800=-1, -3@900=-5", ok);
    }
    {
        Stepper s(StepMode::OneHalf);
        CHECK("1.5: a gap of 299 ms continues the alternation (1 then 2)",
              s.steps(1, 0) == 1 && s.steps(1, 299) == 2);
        Stepper t(StepMode::OneHalf);
        CHECK("1.5: a gap of 300 ms resets (next click gives 1)",
              t.steps(1, 0) == 1 && t.steps(1, 300) == 1);
    }
    {
        Stepper s(StepMode::OneHalf);
        CHECK("1.5: a multi-click notification alternates inside it (4 clicks give 6)", s.steps(4, 0) == 6);
        CHECK("  ...and carries the alternation to the next notification (next click gives 1)",
              s.steps(1, 100) == 1);
        Stepper t(StepMode::OneHalf);
        CHECK("1.5: 3 clicks give 4 and the next notification starts with 2",
              t.steps(3, 0) == 4 && t.steps(1, 100) == 2);
        Stepper n(StepMode::OneHalf);
        CHECK("1.5: negative clicks alternate too (-3 gives -4, next -1 gives -2)",
              n.steps(-3, 0) == -4 && n.steps(-1, 100) == -2);
    }
    {
        Stepper s(StepMode::OneHalf);
        bool rev = s.steps(1, 0) == 1 && s.steps(-1, 100) == -1 && s.steps(1, 200) == 1;
        CHECK("1.5: a reversal resets the alternation", rev);
        Stepper z(StepMode::OneHalf);
        z.steps(1, 0);
        CHECK("1.5: zero clicks give zero and record nothing",
              z.steps(0, 100) == 0 && z.steps(1, 299) == 2);
    }

    std::printf("%s: %d ok, %d failure(s)\n", g_fail ? "FAILED" : "PASSED", g_ok, g_fail);
    return g_fail ? 1 : 0;
}
