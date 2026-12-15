// SPDX-License-Identifier: GPL-3.0-or-later
// roller-remap: what the HMI hook sends the helper.
//
// One datagram per steering-wheel event, on a Unix datagram socket:
//   byte 0  'R' (kMagic)
//   byte 1  the event's low byte: 0x07 roller turn (0xB505/0x8007), 0x08 roller press (0xB505/0x8008)
//   byte 2  the event's payload byte, unchanged
// Roller turn: value - 0x7f = clicks in that notification (0x80 = 1 up, 0x7e = 1 down, 0x7f = idle).
// Stage 1 forwards only the turn; the press code is reserved for the mute stage.
#pragma once

#include <cstdint>

namespace roller_remap {

constexpr const char *kDefaultSocket = "/run/roller-remap/roller.sock";
constexpr const char *kSocketEnv = "ROLLER_REMAP_SOCKET";  // overrides kDefaultSocket (hook and helper)

constexpr uint8_t kMagic = 'R';
constexpr uint8_t kEventTurn = 0x07;
constexpr uint8_t kEventPress = 0x08;
constexpr int kDatagramSize = 3;

constexpr uint16_t kWheelService = 0xB505;  // SteeringWheelPushButton
constexpr uint16_t kTurnEvent = 0x8007;     // roller turn
constexpr uint8_t kRollerIdle = 0x7f;

// The value a roller turn notification carries, as clicks: + up, - down, 0 idle.
inline int roller_clicks(uint8_t value) { return static_cast<int>(value) - kRollerIdle; }

}  // namespace roller_remap
