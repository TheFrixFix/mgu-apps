// SPDX-License-Identifier: GPL-3.0-or-later
// roller-remap hook: preloaded into the HMI (HmiMain3D).
//
// Overrides CommonAPI::SomeIP::Connection::handleProxyReceive, which every SOME/IP message for every proxy in
// the HMI passes through (car-docs/steering-wheel-remap.md, Option A; mgu-inputgate does the same for the
// iDrive knob). Roller turn notifications (0xB505/0x8007) go to the helper over a Unix datagram socket instead
// of the HMI. Everything else, and a roller turn the helper can't take (no socket, helper gone, queue full),
// goes on to the real function unchanged: then the roller does what it always did.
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

#include <cstdlib>
#include <memory>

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
sockaddr_un g_addr;
socklen_t g_addr_len = 0;

void init() {
    g_real = reinterpret_cast<RealFn>(dlsym(RTLD_NEXT, kSymbol));

    const char *path = getenv(roller_remap::kSocketEnv);
    if (!path || !*path) path = roller_remap::kDefaultSocket;
    memset(&g_addr, 0, sizeof g_addr);
    g_addr.sun_family = AF_UNIX;
    size_t n = strlen(path);
    if (n >= sizeof g_addr.sun_path) return;  // no forwarding: every message passes
    memcpy(g_addr.sun_path, path, n);
    g_addr_len = static_cast<socklen_t>(offsetof(sockaddr_un, sun_path) + n + 1);
    g_fd = socket(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
}

// True if the helper's socket took the datagram.
bool forward(uint8_t event, uint8_t value) {
    if (g_fd < 0) return false;
    const uint8_t d[roller_remap::kDatagramSize] = {roller_remap::kMagic, event, value};
    int saved = errno;  // the HMI's code must not see our errno
    ssize_t r = sendto(g_fd, d, sizeof d, MSG_DONTWAIT | MSG_NOSIGNAL, reinterpret_cast<const sockaddr *>(&g_addr),
                       g_addr_len);
    errno = saved;
    return r == static_cast<ssize_t>(sizeof d);
}

bool take_roller_turn(const std::shared_ptr<vsomeip::message> &m) {
    if (!m || m->get_service() != roller_remap::kWheelService || m->get_method() != roller_remap::kTurnEvent ||
        m->get_message_type() != vsomeip::message_type_e::MT_NOTIFICATION)
        return false;
    std::shared_ptr<vsomeip::payload> p = m->get_payload();
    if (!p || p->get_length() < 1) return false;
    return forward(roller_remap::kEventTurn, p->get_data()[0]);
}

}  // namespace

void CommonAPI::SomeIP::Connection::handleProxyReceive(const std::shared_ptr<vsomeip::message> &_message) {
    pthread_once(&g_once, init);
    if (take_roller_turn(_message)) return;
    if (g_real) g_real(this, _message);
}
