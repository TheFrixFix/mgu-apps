// SPDX-License-Identifier: GPL-3.0-or-later
// roller-remap: times the roller's press (pure, no I/O; unit-tested by test/press_test.cpp).
//
// The wheel sends 01 when the roller goes down and 00 when it comes up, and no long-press code. A press is short up to
// kShortPressMs, the center-console knob's own limit; a longer one does nothing.
#pragma once

#include <cstdint>

namespace roller_remap {

constexpr int kShortPressMs = 729;
// A press this old counts as over for the turns: its 00 got lost, and the volume must not stay dead.
constexpr int kHeldLimitMs = 5000;

class PressTimer {
public:
    // A 01. One while a press is open starts a new press (the last 00 got lost).
    void down(int64_t now_ms) {
        down_ = true;
        since_ms_ = now_ms;
    }

    // A 00; true if it ends a short press. One with no 01 before it is no press.
    bool up(int64_t now_ms) {
        const bool is_short = down_ && now_ms - since_ms_ <= kShortPressMs;
        down_ = false;
        return is_short;
    }

    // The roller is held down now, so its turns don't count.
    bool held(int64_t now_ms) const { return down_ && now_ms - since_ms_ < kHeldLimitMs; }

    void reset() { down_ = false; }

private:
    bool down_ = false;
    int64_t since_ms_ = 0;
};

}  // namespace roller_remap
