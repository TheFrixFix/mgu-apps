// SPDX-License-Identifier: GPL-3.0-or-later
// roller-remap: step modes for the roller's volume steps (pure, no I/O; unit-tested by test/accel_test.cpp).
//
// The roller sends a notification about every 100 ms while it turns, carrying the clicks of that window
// (value - 0x7f), and goes back to idle (0x7f) between clicks. So the time since the previous notification
// with clicks says how fast the hand turns (visit 4, temp/visit4/roller-test.tsv in the workspace):
//   deliberate single clicks  >= 300 ms apart (mostly 400-1000 ms)
//   a brisk turn              150-300 ms apart (one idle notification in between)
//   a fast spin               < 150 ms apart (back to back, ~100 ms; 40-70 ms when a window splits)
//
// In the accelerating modes, steps = clicks x multiplier(gap), where the gap is measured to the previous
// notification with clicks **in the same direction**: the first notification after a pause or a reversal is
// always x1, so a slow single click is exactly one step (fine control) and a reversal resets the acceleration.
// Then the safety limits:
//   - a cap per notification (up and down apart): an accelerated step never exceeds it. The knob's own fastest
//     notifications on visit 4 moved the volume +4 and -7, so Medium caps at +3 / -4 and Low at +2 / -3;
//   - upward only, a budget of extra (accelerated) steps per second, a token bucket that starts full: however long
//     a fast spin up lasts, acceleration adds at most this many steps a second;
//   - acceleration never sends fewer steps than the notification's own clicks (1: exactly the clicks, 2: twice).
//
// The nine modes:
//   1, 1-low, 1-medium
//             1 step per click, with no, low or medium acceleration (1-low is the default).
//   2         2 steps per click, flat (no acceleration).
//   2-accel   2 steps per click, with the low acceleration curve {2, 2, 3, 3, 4, 2}.
//   button-250, button-400, button-600
//             button-like with a threshold T of 250, 400 or 600 ms. The first click of a notification is on
//             its own (1 step) when it is the first notification, follows a reversal, or comes >= T ms after
//             the previous notification with clicks; every other click is 2 steps. No acceleration, no caps.
//   1.5       clicks give 1, 2, 1, 2 ... steps in a row, across and inside notifications. The alternation
//             resets (next click gives 1) after a gap >= 300 ms, on a reversal, or at the first notification.
#pragma once

#include <cstdint>
#include <cstdlib>
#include <cstring>

namespace roller_remap {

// Medium is the curve the user picked on the car as "Low" (visit 5, 2026-12-14); Low is gentler still: a fast
// single click doubles, but a notification never goes past +2 / -3, with half the upward budget (2026-12-14).
enum class Accel { Off = 0, Low = 1, Medium = 2 };

struct AccelCurve {
    int slow_mult;      // steps per click of a slow turn, the least any click gets (2 in the 2-step modes)
    int brisk_mult;     // ... at a gap < kBriskMs
    int fast_mult;      // ... at a gap < kFastMs
    int cap_up;        // most steps one accelerated notification sends, up
    int cap_down;       // ... and down
    int up_bonus_per_s; // extra up steps acceleration may add per second (token bucket, starts full)
};

constexpr int kBriskMs = 300;
constexpr int kFastMs = 150;
constexpr int kHalfResetMs = 300;  // 1.5: a pause this long starts the next click on 1 step again

// Off is the same everywhere: exactly the clicks, or twice the clicks with double_steps.
inline AccelCurve accel_curve(Accel a, bool double_steps = false) {
    switch (a) {
    case Accel::Low: return double_steps ? AccelCurve{2, 2, 3, 3, 4, 2} : AccelCurve{1, 1, 2, 2, 3, 3};
    case Accel::Medium: return double_steps ? AccelCurve{2, 2, 3, 4, 6, 3} : AccelCurve{1, 1, 2, 3, 4, 6};
    case Accel::Off: break;
    }
    return double_steps ? AccelCurve{2, 2, 2, 0, 0, 0} : AccelCurve{1, 1, 1, 0, 0, 0};
}

class Accelerator {
public:
    explicit Accelerator(Accel a = Accel::Off, bool double_steps = false) { set(a, double_steps); }

    // A new level, or double steps switched, resets the history and refills the budget.
    void set(Accel a, bool double_steps = false) {
        level_ = a;
        double_steps_ = double_steps;
        curve_ = accel_curve(a, double_steps);
        have_prev_ = false;
        tokens_milli_ = curve_.up_bonus_per_s * 1000L;
    }
    Accel level() const { return level_; }
    bool double_steps() const { return double_steps_; }
    // steps per click without acceleration
    int per_click() const { return curve_.slow_mult; }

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

        const int slow = curve_.slow_mult;
        int mult = slow;
        if (same_dir && gap >= 0) mult = gap < kFastMs ? curve_.fast_mult : gap < kBriskMs ? curve_.brisk_mult : slow;
        if (mult <= slow) return clicks * slow;
        const int n = std::abs(clicks) * slow;  // the steps without acceleration
        const int cap = clicks > 0 ? curve_.cap_up : curve_.cap_down;
        int want = std::abs(clicks) * mult;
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
    bool double_steps_ = false;
    AccelCurve curve_{1, 1, 1, 0, 0, 0};
    bool have_prev_ = false;
    int64_t prev_ms_ = 0;
    int prev_clicks_ = 0;
    int64_t tokens_milli_ = 0;
};

enum class StepMode {
    One = 0,
    OneLow,
    OneMedium,
    Two,
    TwoAccel,
    Button250,
    Button400,
    Button600,
    OneHalf,
};

inline const char *step_mode_name(StepMode m) {
    switch (m) {
    case StepMode::One: return "1";
    case StepMode::OneLow: return "1-low";
    case StepMode::OneMedium: return "1-medium";
    case StepMode::Two: return "2";
    case StepMode::TwoAccel: return "2-accel";
    case StepMode::Button250: return "button-250";
    case StepMode::Button400: return "button-400";
    case StepMode::Button600: return "button-600";
    case StepMode::OneHalf: return "1.5";
    }
    return "1-low";
}

// "1", "1-low", "1-medium", "2", "2-accel", "button-250", "button-400", "button-600" or "1.5" ->
// true and *out; anything else -> false.
inline bool step_mode_parse(const char *s, StepMode *out) {
    if (!s) return false;
    static const StepMode all[] = {StepMode::One,      StepMode::OneLow,    StepMode::OneMedium,
                                   StepMode::Two,      StepMode::TwoAccel, StepMode::Button250,
                                   StepMode::Button400, StepMode::Button600, StepMode::OneHalf};
    for (StepMode m : all)
        if (strcmp(s, step_mode_name(m)) == 0) { *out = m; return true; }
    return false;
}

class Stepper {
public:
    explicit Stepper(StepMode m = StepMode::OneLow) { set(m); }

    // A new mode resets all history and refills the acceleration budget.
    void set(StepMode m) {
        mode_ = m;
        have_prev_ = false;
        prev_ms_ = 0;
        prev_clicks_ = 0;
        next_is_one_ = true;
        switch (m) {
        case StepMode::One: accel_.set(Accel::Off, false); break;
        case StepMode::OneLow: accel_.set(Accel::Low, false); break;
        case StepMode::OneMedium: accel_.set(Accel::Medium, false); break;
        case StepMode::Two: accel_.set(Accel::Off, true); break;
        case StepMode::TwoAccel: accel_.set(Accel::Low, true); break;
        default: accel_.set(Accel::Off, false); break;
        }
    }
    StepMode mode() const { return mode_; }

    // clicks of one notification (non-zero), its time in ms (monotonic) -> the steps to send.
    int steps(int clicks, int64_t now_ms) {
        if (clicks == 0) return 0;
        switch (mode_) {
        case StepMode::One:
        case StepMode::OneLow:
        case StepMode::OneMedium:
        case StepMode::Two:
        case StepMode::TwoAccel:
            return accel_.steps(clicks, now_ms);
        case StepMode::Button250: return button_steps(clicks, now_ms, 250);
        case StepMode::Button400: return button_steps(clicks, now_ms, 400);
        case StepMode::Button600: return button_steps(clicks, now_ms, 600);
        case StepMode::OneHalf: return half_steps(clicks, now_ms);
        }
        return 0;
    }

private:
    int button_steps(int clicks, int64_t now_ms, int64_t threshold_ms) {
        const bool same_dir = have_prev_ && ((clicks > 0) == (prev_clicks_ > 0));
        const bool alone = !same_dir || now_ms - prev_ms_ >= threshold_ms;
        record(clicks, now_ms);
        const int n = 2 * std::abs(clicks) - (alone ? 1 : 0);
        return clicks > 0 ? n : -n;
    }

    int half_steps(int clicks, int64_t now_ms) {
        const bool same_dir = have_prev_ && ((clicks > 0) == (prev_clicks_ > 0));
        if (!same_dir || now_ms - prev_ms_ >= kHalfResetMs) next_is_one_ = true;
        int n = 0;
        for (int i = 0; i < std::abs(clicks); ++i) {
            n += next_is_one_ ? 1 : 2;
            next_is_one_ = !next_is_one_;
        }
        record(clicks, now_ms);
        return clicks > 0 ? n : -n;
    }

    void record(int clicks, int64_t now_ms) {
        have_prev_ = true;
        prev_ms_ = now_ms;
        prev_clicks_ = clicks;
    }

    StepMode mode_ = StepMode::OneLow;
    Accelerator accel_;
    bool have_prev_ = false;
    int64_t prev_ms_ = 0;
    int prev_clicks_ = 0;
    bool next_is_one_ = true;
};

}  // namespace roller_remap
