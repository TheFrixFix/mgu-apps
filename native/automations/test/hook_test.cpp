// SPDX-License-Identifier: GPL-3.0-or-later
// hook_test: the HMI hook, preloaded, between a caller and a fake CommonAPI-SomeIP (fake_capi.cpp).
// Messages are built by the car's own vsomeip 2 shim (libvsomeip.so.2 -> libvsomeip3.so.3.1.34), so the hook's
// vtable calls (service, method, message type, payload) are checked against the car's real message objects.
//
// Run with LD_PRELOAD=<hook> (optionally with mgu-inputgate.so before or after it) and ROLLER_REMAP_SOCKET set.
#include <vsomeip/vsomeip.hpp>  // vsomeip 2 API

#include <errno.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>

#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <string>

#include "protocol.h"

namespace CommonAPI {
namespace SomeIP {
class Connection {
public:
    void handleProxyReceive(const std::shared_ptr<vsomeip::message> &_message);
};
}  // namespace SomeIP
}  // namespace CommonAPI

extern "C" int fake_capi_count();
extern "C" void fake_capi_last(unsigned *service, unsigned *method, int *byte);

static int g_fail = 0;
#define CHECK(cond, what)                                              \
    do {                                                               \
        if (cond) printf("ok   %s\n", what);                           \
        else { printf("FAIL %s  (%s:%d)\n", what, __FILE__, __LINE__); ++g_fail; } \
    } while (0)

static CommonAPI::SomeIP::Connection *g_conn = reinterpret_cast<CommonAPI::SomeIP::Connection *>(0x1000);
static const char *g_path;

static std::shared_ptr<vsomeip::message> msg(unsigned service, unsigned method, int byte,
                                             vsomeip::message_type_e type = vsomeip::message_type_e::MT_NOTIFICATION) {
    auto rt = vsomeip::runtime::get();
    std::shared_ptr<vsomeip::message> m = rt->create_notification(false);
    m->set_service(static_cast<vsomeip::service_t>(service));
    m->set_instance(1);
    m->set_method(static_cast<vsomeip::method_t>(method));
    m->set_message_type(type);
    vsomeip::byte_t b = static_cast<vsomeip::byte_t>(byte);
    m->set_payload(byte < 0 ? rt->create_payload() : rt->create_payload(&b, 1));
    return m;
}

// Delivers m; true if it reached the fake CommonAPI (the HMI side).
static bool deliver(const std::shared_ptr<vsomeip::message> &m) {
    int before = fake_capi_count();
    g_conn->handleProxyReceive(m);
    return fake_capi_count() == before + 1;
}

static int bind_helper_socket(const std::string &path) {
    int fd = socket(AF_UNIX, SOCK_DGRAM, 0);
    sockaddr_un a;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    strncpy(a.sun_path, path.c_str(), sizeof a.sun_path - 1);
    unlink(path.c_str());
    if (bind(fd, reinterpret_cast<sockaddr *>(&a), sizeof a) != 0) {
        perror("bind");
        exit(1);
    }
    timeval tv = {0, 200000};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    return fd;
}

// The next datagram as "R 07 80"-style hex, or "" if none within 200 ms.
static std::string recv_hex(int fd) {
    unsigned char d[16];
    ssize_t n = recv(fd, d, sizeof d, 0);
    std::string s;
    char h[4];
    for (ssize_t i = 0; i < n; ++i) {
        snprintf(h, sizeof h, i ? " %02x" : "%02x", d[i]);
        s += h;
    }
    return s;
}

static void drain(int fd) {
    timeval tv = {0, 1000};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
    while (!recv_hex(fd).empty()) {}
    tv = {0, 200000};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
}

// The roller's press with the helper's press socket opened, closed and gone at every point of it.
static void test_press() {
    const std::string path = roller_remap::press_socket(g_path);
    const auto press = [](int value) { return deliver(msg(0xB505, 0x8008, value)); };
    unlink(path.c_str());

    CHECK(press(0x00), "press, mute off: the value at subscribe (00) passes");
    CHECK(press(0x01) && press(0x00), "  ...and so does a press, 01 and 00");

    int fd = bind_helper_socket(path);
    CHECK(press(0x00), "press, mute on: a 00 with no 01 before it passes");
    CHECK(recv_hex(fd).empty(), "  ...and isn't sent to the helper");
    CHECK(!press(0x01) && recv_hex(fd) == "52 08 01", "01 kept from the HMI, sent as 52 08 01");
    CHECK(!press(0x00) && recv_hex(fd) == "52 08 00", "00 kept from the HMI, sent as 52 08 00");
    CHECK(press(0x00), "  ...a second 00 passes");
    CHECK(deliver(msg(0xB505, 0x8008, 0x01, vsomeip::message_type_e::MT_RESPONSE)), "b505/8008 as a response passes");
    CHECK(deliver(msg(0xB505, 0x8008, -1)), "a press with an empty payload passes");
    CHECK(press(0x03), "an unknown value passes");
    CHECK(recv_hex(fd).empty(), "  ...none of these went to the helper");

    // the helper gone between down and up, its socket file left behind (a crash) or removed (mute off)
    CHECK(!press(0x01), "01 taken, then the helper crashes");
    close(fd);
    CHECK(!press(0x00), "  ...its 00 is kept from the HMI all the same");
    CHECK(press(0x01) && press(0x00), "  ...and the next press passes whole");
    fd = bind_helper_socket(path);
    CHECK(!press(0x01), "01 taken, then the mute is switched off");
    close(fd);
    unlink(path.c_str());
    CHECK(!press(0x00), "  ...its 00 is kept from the HMI all the same");

    // the mute switched on between down and up
    CHECK(press(0x01), "01 passed, then the mute is switched on");
    fd = bind_helper_socket(path);
    CHECK(press(0x00), "  ...its 00 passes");
    CHECK(recv_hex(fd).empty(), "  ...and isn't sent to the helper");
    CHECK(!press(0x01) && !press(0x00), "  ...and the next press is the helper's");
    drain(fd);

    // lost releases
    CHECK(!press(0x01) && !press(0x01) && !press(0x00), "a lost 00 of a taken press: the next press is taken whole");
    drain(fd);
    close(fd);
    unlink(path.c_str());
    CHECK(press(0x01), "01 passed, its 00 lost, the mute switched on");
    fd = bind_helper_socket(path);
    CHECK(press(0x01) && press(0x00), "  ...the HMI gets the next press whole, so its open one ends");
    CHECK(!press(0x01) && !press(0x00), "  ...and the one after is the helper's");
    drain(fd);

    errno = 4321;
    press(0x01);
    press(0x00);
    CHECK(errno == 4321, "errno unchanged by a forwarded press");
    close(fd);
    unlink(path.c_str());
}

int main() {
    g_path = getenv("ROLLER_REMAP_SOCKET");
    if (!g_path) {
        fprintf(stderr, "ROLLER_REMAP_SOCKET not set\n");
        return 2;
    }
    unlink(g_path);
    const unsigned W = 0xB505;

    // No helper: everything reaches the HMI, the roller included.
    CHECK(deliver(msg(W, 0x8007, 0x80)), "no helper socket: roller turn passes to the HMI");
    unsigned s, m;
    int b;
    fake_capi_last(&s, &m, &b);
    CHECK(s == W && m == 0x8007 && b == 0x80, "  ...unchanged (b505/8007 80)");

    int fd = bind_helper_socket(g_path);
    CHECK(!deliver(msg(W, 0x8007, 0x80)), "helper up: roller turn 80 kept from the HMI");
    CHECK(recv_hex(fd) == "52 07 80", "  ...and sent to the helper as 52 07 80");
    CHECK(!deliver(msg(W, 0x8007, 0x7f)), "roller idle 7f kept from the HMI");
    CHECK(recv_hex(fd) == "52 07 7f", "  ...and sent as 52 07 7f");
    CHECK(!deliver(msg(W, 0x8007, 0x79)), "fast spin 79 (6 down) kept from the HMI");
    CHECK(recv_hex(fd) == "52 07 79", "  ...and sent as 52 07 79");

    CHECK(deliver(msg(W, 0x8008, 0x01)), "mute off (no press socket): roller press passes");
    CHECK(deliver(msg(W, 0x8008, 0x00)), "  ...and its release");
    CHECK(deliver(msg(W, 0x8002, 0x01)), "wheel volume button passes");
    CHECK(deliver(msg(W, 0x8005, 0x01)), "list button passes");
    CHECK(deliver(msg(0xB504, 0x8007, 0x80)), "other service, same event id, passes");
    CHECK(deliver(msg(0xB508, 0x8002, 0x01)), "iDrive knob (FrontCCU) passes");
    CHECK(deliver(msg(W, 0x8007, 0x80, vsomeip::message_type_e::MT_RESPONSE)), "b505/8007 as a response passes");
    CHECK(deliver(msg(W, 0x8007, -1)), "roller turn with an empty payload passes");
    CHECK(recv_hex(fd).empty(), "  ...none of these went to the helper");

    errno = 4321;
    deliver(msg(W, 0x8007, 0x80));
    CHECK(errno == 4321, "errno unchanged by a forwarded turn");
    drain(fd);
    test_press();

    // Helper alive but not reading: once its queue is full the turns pass, and nothing blocks.
    int passed = 0;
    auto t0 = std::chrono::steady_clock::now();
    for (int i = 0; i < 2000; ++i) passed += deliver(msg(W, 0x8007, 0x80));
    double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
    printf("     (queue full after %d datagrams; 2000 deliveries in %.1f ms)\n", 2000 - passed, ms);
    CHECK(passed > 0 && passed < 2000, "full helper queue: later turns pass to the HMI");
    CHECK(ms < 2000, "  ...without blocking");
    drain(fd);

    close(fd);
    unlink(g_path);
    CHECK(deliver(msg(W, 0x8007, 0x80)), "helper gone: roller turn passes again");

    printf("%s: %d failure(s)\n", g_fail ? "FAILED" : "PASSED", g_fail);
    return g_fail ? 1 : 0;
}
