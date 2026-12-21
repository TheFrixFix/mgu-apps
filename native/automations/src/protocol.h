// SPDX-License-Identifier: GPL-3.0-or-later
// roller-remap: what the HMI hook sends the helper.
//
// One datagram per steering-wheel event, on a Unix datagram socket:
//   byte 0  'R' (kMagic)
//   byte 1  the event's low byte: 0x07 roller turn (0xB505/0x8007), 0x08 roller press (0xB505/0x8008)
//   byte 2  the event's payload byte, unchanged
// Roller turn: value - 0x7f = clicks in that notification (0x80 = 1 up, 0x7e = 1 down, 0x7f = idle).
// Roller press: 01 down, 00 up.
//
// Turns go to the helper's socket, presses to a second one beside it (press_socket). The helper has the second one
// open only while the press mutes, so a press the hook can't deliver there is the HMI's, as stock.
#pragma once

#include <cstdint>
#include <string>

namespace roller_remap {

constexpr const char *kDefaultSocket = "/run/roller-remap/roller.sock";
constexpr const char *kSocketEnv = "ROLLER_REMAP_SOCKET";  // overrides kDefaultSocket (hook and helper)

constexpr uint8_t kMagic = 'R';
constexpr uint8_t kEventTurn = 0x07;
constexpr uint8_t kEventPress = 0x08;
constexpr int kDatagramSize = 3;

constexpr uint16_t kWheelService = 0xB505;  // SteeringWheelPushButton
constexpr uint16_t kTurnEvent = 0x8007;     // roller turn
constexpr uint16_t kPressEvent = 0x8008;    // roller press
constexpr uint8_t kRollerIdle = 0x7f;
constexpr uint8_t kPressDown = 0x01;
constexpr uint8_t kPressUp = 0x00;

// The presses' socket, beside the turns' one at `socket`.
inline std::string press_socket(const std::string &socket) { return socket + ".press"; }

// The value a roller turn notification carries, as clicks: + up, - down, 0 idle.
inline int roller_clicks(uint8_t value) { return static_cast<int>(value) - kRollerIdle; }

}  // namespace roller_remap
