// SPDX-License-Identifier: GPL-3.0-or-later
// roller-remap: acceleration of the roller's volume steps (pure, no I/O; unit-tested by test/accel_test.cpp).
//
// The roller sends a notification about every 100 ms while it turns, carrying the clicks of that window
// (value - 0x7f), and goes back to idle (0x7f) between clicks. So the time since the previous notification
// with clicks says how fast the hand turns (visit 4, temp/visit4/roller-test.tsv in the workspace):
//   deliberate single clicks  >= 300 ms apart (mostly 400-1000 ms)
//   a brisk turn              150-300 ms apart (one idle notification in between)
//   a fast spin               < 150 ms apart (back to back, ~100 ms; 40-70 ms when a window splits)
//
// steps = clicks x multiplier(gap), where the gap is measured to the previous notification with clicks **in the
// same direction**: the first notification after a pause or a reversal is always x1, so a slow single click is
// exactly one step (fine control) and a reversal resets the acceleration. Then the safety limits:
//   - a cap per notification (up and down apart): an accelerated step never exceeds it. The knob's own fastest
//     notifications on visit 4 moved the volume +4 and -7, so Medium caps at +3 / -4 and Low at +2 / -3;
//   - upward only, a budget of extra (accelerated) steps per second, a token bucket that starts full: however long
//     a fast spin up lasts, acceleration adds at most this many steps a second;
//   - acceleration never sends fewer steps than the notification's own clicks (Off: exactly the clicks, as before).
#pragma once

#include <cstdint>
#include <cstdlib>
#include <cstring>

namespace roller_remap {

// Medium is the curve the user picked on the car as "Low" (visit 5, 2026-12-14); Low is gentler still: a fast
// single click doubles, but a notification never goes past +2 / -3, with half the upward budget (2026-12-14).
enum class Accel { Off = 0, Low = 1, Medium = 2 };

struct AccelCurve {
    int brisk_mult;     // gap < kBriskMs
    int fast_mult;      // gap < kFastMs
    int cap_up;         // most steps one accelerated notification sends, up
    int cap_down;       // ... and down
    int up_bonus_per_s; // extra up steps acceleration may add per second (token bucket, starts full)
};

constexpr int kBriskMs = 300;
constexpr int kFastMs = 150;

// Off is x1 everywhere: exactly the clicks.
inline AccelCurve accel_curve(Accel a) {
    switch (a) {
    case Accel::Low: return {1, 2, 2, 3, 3};
    case Accel::Medium: return {1, 2, 3, 4, 6};
    case Accel::Off: break;
    }
    return {1, 1, 0, 0, 0};
}

inline const char *accel_name(Accel a) {
    switch (a) {
    case Accel::Low: return "low";
    case Accel::Medium: return "medium";
    case Accel::Off: break;
    }
    return "off";
}

// "off", "low", "medium" -> true and *out; anything else -> false.
inline bool accel_parse(const char *s, Accel *out) {
    static const Accel all[] = {Accel::Off, Accel::Low, Accel::Medium};
    for (Accel a : all)
        if (strcmp(s, accel_name(a)) == 0) { *out = a; return true; }
    return false;
}

class Accelerator {
public:
    explicit Accelerator(Accel a = Accel::Off) { set(a); }

    // A new level resets the history and refills the budget.
    void set(Accel a) {
        level_ = a;
        curve_ = accel_curve(a);
        have_prev_ = false;
        tokens_milli_ = curve_.up_bonus_per_s * 1000L;
    }
    Accel level() const { return level_; }

    // clicks of one notification (non-zero), its time in ms (monotonic) -> the steps to send.
    int steps(int clicks, int64_t now_ms) {
        if (clicks == 0) return 0;
        const int64_t gap = have_prev_ ? now_ms - prev_ms_ : -1;
        const bool same_dir = have_prev_ && ((clicks > 0) == (prev_clicks_ > 0));
        // refill the up budget for the time since the last notification
        if (have_prev_ && gap > 0) {
            const int64_t full = curve_.up_bonus_per_s * 1000L;
            const int64_t add = gap >= 1000 ? full : curve_.up_bonus_per_s * gap;
            tokens_milli_ = tokens_milli_ + add > full ? full : tokens_milli_ + add;
        }
        have_prev_ = true;
        prev_ms_ = now_ms;
        prev_clicks_ = clicks;

        int mult = 1;
        if (same_dir && gap >= 0) mult = gap < kFastMs ? curve_.fast_mult : gap < kBriskMs ? curve_.brisk_mult : 1;
        const int n = std::abs(clicks);
        if (mult <= 1) return clicks;
        const int cap = clicks > 0 ? curve_.cap_up : curve_.cap_down;
        int want = n * mult;
        if (want > cap) want = cap;
        if (want < n) want = n;
        int bonus = want - n;
        if (clicks > 0 && bonus > 0) {
            const int64_t avail = tokens_milli_ / 1000;
            if (bonus > avail) bonus = static_cast<int>(avail);
            tokens_milli_ -= bonus * 1000L;
        }
        return clicks > 0 ? n + bonus : -(n + bonus);
    }

private:
    Accel level_ = Accel::Off;
    AccelCurve curve_{1, 1, 0, 0, 0};
    bool have_prev_ = false;
    int64_t prev_ms_ = 0;
    int prev_clicks_ = 0;
    int64_t tokens_milli_ = 0;
};

}  // namespace roller_remap
