// SPDX-License-Identifier: GPL-3.0-or-later
// roller-remap hook: preloaded into the HMI (HmiMain3D).
//
// Overrides CommonAPI::SomeIP::Connection::handleProxyReceive, which every SOME/IP message for every proxy in
// the HMI passes through (car-docs/steering-wheel-remap.md, Option A; mgu-inputgate does the same for the
// iDrive knob). Roller turn notifications (0xB505/0x8007) go to the helper over a Unix datagram socket instead
// of the HMI, and roller presses (0x8008) over a second one, which the helper has open only while the press mutes.
// Everything else, and a turn or press the helper can't take (no socket, helper gone, queue full), goes on to the
// real function unchanged: then the roller does what it always did. A press goes whole to one side: whoever got its
// 01 gets its 00 (take_roller_press).
//
// Chains with other preloads (mgu-inputgate) through dlsym(RTLD_NEXT). Never blocks: the send is non-blocking.
#include <vsomeip/vsomeip.hpp>  // vsomeip 2 API (third_party/vsomeip/interface/compat), as CommonAPI-SomeIP 3.1.12 uses

#include <dlfcn.h>
#include <errno.h>
#include <pthread.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#include <atomic>
#include <cstddef>
#include <cstdlib>
#include <memory>
#include <string>

#include "protocol.h"

#define EXPORT __attribute__((visibility("default")))

namespace CommonAPI {
namespace SomeIP {
// Only the member we override. Its mangled name must be the car's:
// _ZN9CommonAPI6SomeIP10Connection18handleProxyReceiveERKSt10shared_ptrIN7vsomeip7messageEE
class Connection {
public:
    EXPORT void handleProxyReceive(const std::shared_ptr<vsomeip::message> &_message);
};
}  // namespace SomeIP
}  // namespace CommonAPI

namespace {

using RealFn = void (*)(CommonAPI::SomeIP::Connection *, const std::shared_ptr<vsomeip::message> &);
constexpr const char *kSymbol = "_ZN9CommonAPI6SomeIP10Connection18handleProxyReceiveERKSt10shared_ptrIN7vsomeip7messageEE";

pthread_once_t g_once = PTHREAD_ONCE_INIT;
RealFn g_real = nullptr;
int g_fd = -1;

struct Target {
    sockaddr_un addr;
    socklen_t len = 0;  // 0: no such socket, nothing is forwarded there
};
Target g_turns;
Target g_presses;

// Who got the last press's 01, and so gets its 00.
enum class Press { None, Helper, Hmi };
std::atomic<Press> g_press_owner{Press::None};

void set_target(Target *t, const std::string &path) {
    memset(&t->addr, 0, sizeof t->addr);
    t->addr.sun_family = AF_UNIX;
    if (path.size() >= sizeof t->addr.sun_path) return;  // no forwarding: these messages pass
    memcpy(t->addr.sun_path, path.data(), path.size());
    t->len = static_cast<socklen_t>(offsetof(sockaddr_un, sun_path) + path.size() + 1);
}

void init() {
    g_real = reinterpret_cast<RealFn>(dlsym(RTLD_NEXT, kSymbol));

    const char *path = getenv(roller_remap::kSocketEnv);
    if (!path || !*path) path = roller_remap::kDefaultSocket;
    set_target(&g_turns, path);
    set_target(&g_presses, roller_remap::press_socket(path));
    g_fd = socket(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
}

// True if the helper's socket took the datagram.
bool forward(const Target &to, uint8_t event, uint8_t value) {
    if (g_fd < 0 || to.len == 0) return false;
    const uint8_t d[roller_remap::kDatagramSize] = {roller_remap::kMagic, event, value};
    int saved = errno;  // the HMI's code must not see our errno
    ssize_t r = sendto(g_fd, d, sizeof d, MSG_DONTWAIT | MSG_NOSIGNAL, reinterpret_cast<const sockaddr *>(&to.addr),
                       to.len);
    errno = saved;
    return r == static_cast<ssize_t>(sizeof d);
}

// True if the press's message is the helper's. A 01 is offered to the helper, unless the HMI has an open press (its
// 00 got lost, or the value came again): the HMI must see that one end. A 00 goes where the 01 went, also when the
// helper is gone by then; one with no 01 before it (the value at subscribe) is the HMI's.
bool take_roller_press(uint8_t value) {
    const Press owner = g_press_owner.load();
    if (value == roller_remap::kPressDown) {
        const bool taken = owner != Press::Hmi && forward(g_presses, roller_remap::kEventPress, value);
        g_press_owner.store(taken ? Press::Helper : Press::Hmi);
        return taken;
    }
    if (value != roller_remap::kPressUp) return false;
    g_press_owner.store(Press::None);
    if (owner != Press::Helper) return false;
    forward(g_presses, roller_remap::kEventPress, value);
    return true;
}

// True if the message was a roller turn or press the helper took: the HMI must not get it.
bool take_roller(const std::shared_ptr<vsomeip::message> &m) {
    if (!m || m->get_service() != roller_remap::kWheelService) return false;
    const vsomeip::method_t event = m->get_method();
    if ((event != roller_remap::kTurnEvent && event != roller_remap::kPressEvent) ||
        m->get_message_type() != vsomeip::message_type_e::MT_NOTIFICATION)
        return false;
    std::shared_ptr<vsomeip::payload> p = m->get_payload();
    if (!p || p->get_length() < 1) return false;
    const uint8_t value = p->get_data()[0];
    return event == roller_remap::kTurnEvent ? forward(g_turns, roller_remap::kEventTurn, value) : take_roller_press(value);
}

}  // namespace

void CommonAPI::SomeIP::Connection::handleProxyReceive(const std::shared_ptr<vsomeip::message> &_message) {
    pthread_once(&g_once, init);
    if (take_roller(_message)) return;
    if (g_real) g_real(this, _message);
}
