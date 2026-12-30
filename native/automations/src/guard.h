// SPDX-License-Identifier: GPL-3.0-or-later
// roller-remap: a plausibility guard on the roller's turns, before the step mode (pure, no I/O; unit-tested by
// test/guard_test.cpp).
//
// TurnGuard::check passes a turn notification's clicks on, or fewer:
//   - a notification of more than kMaxTurnClicks clicks either way is ignored whole (Implausible): a real turn
//     carries at most 6 in one ~100 ms window (the fastest recorded, visits 4 and 5), and a corrupt or "invalid"
//     byte such as 0xff (+128) or 0x00 (-127) would otherwise step the volume past its top or bottom at once;
//   - upward only, a token bucket of clicks (Limited): kUpBurstClicks at once, refilled at kUpClicksPerS a
//     second. The fastest real turning recorded (16 clicks up in a second) never reaches it, but a burst of
//     queued or repeated notifications can't send more than the bucket holds. Down is never limited: too
//     quiet is safe.
// LogGate lets the helper log the guard's events at most once a second, counting the ones left out.
#pragma once

#include <cstdint>

namespace roller_remap {

constexpr int kMaxTurnClicks = 10;
constexpr int kUpBurstClicks = 12;
constexpr int kUpClicksPerS = 20;

enum class TurnVerdict { Ok, Implausible, Limited };

struct GuardedTurn {
    int clicks;           // the clicks to pass on, 0 for none
    TurnVerdict verdict;  // Ok: all of them
};

class TurnGuard {
public:
    // clicks of one notification, its time in ms (monotonic) -> what to pass on.
    GuardedTurn check(int clicks, int64_t now_ms) {
        refill(now_ms);
        if (clicks > kMaxTurnClicks || clicks < -kMaxTurnClicks) return {0, TurnVerdict::Implausible};
        if (clicks <= 0) return {clicks, TurnVerdict::Ok};
        const int avail = static_cast<int>(tokens_milli_ / 1000);
        const int pass = clicks < avail ? clicks : avail;
        tokens_milli_ -= pass * 1000L;
        return {pass, pass == clicks ? TurnVerdict::Ok : TurnVerdict::Limited};
    }

private:
    void refill(int64_t now_ms) {
        const int64_t full = kUpBurstClicks * 1000L;
        if (have_prev_ && now_ms > prev_ms_) {
            const int64_t gap = now_ms - prev_ms_;
            const int64_t add = gap >= 1000 ? full : kUpClicksPerS * gap;
            tokens_milli_ = tokens_milli_ + add > full ? full : tokens_milli_ + add;
        }
        if (!have_prev_ || now_ms > prev_ms_) prev_ms_ = now_ms;
        have_prev_ = true;
    }

    bool have_prev_ = false;
    int64_t prev_ms_ = 0;
    int64_t tokens_milli_ = kUpBurstClicks * 1000L;  // starts full
};

class LogGate {
public:
    // true if a line may be logged at now_ms; then *left_out is how many were not since the last one.
    bool allow(int64_t now_ms, int *left_out) {
        if (logged_ && now_ms - last_ms_ < 1000) {
            ++left_out_;
            return false;
        }
        *left_out = left_out_;
        left_out_ = 0;
        logged_ = true;
        last_ms_ = now_ms;
        return true;
    }

private:
    bool logged_ = false;
    int64_t last_ms_ = 0;
    int left_out_ = 0;
};

}  // namespace roller_remap
