// SPDX-License-Identifier: GPL-3.0-or-later
// Stands in for the car's libCommonAPI-SomeIP.so.3.1.12 in hook_test: the real handleProxyReceive, which the
// hook (and mgu-inputgate) find with dlsym(RTLD_NEXT). It records what reaches it.
#include <vsomeip/vsomeip.hpp>  // vsomeip 2 API

#include <memory>
#include <vector>

namespace CommonAPI {
namespace SomeIP {
class Connection {
public:
    __attribute__((visibility("default"))) void handleProxyReceive(const std::shared_ptr<vsomeip::message> &_message);
};
}  // namespace SomeIP
}  // namespace CommonAPI

namespace {
struct Seen {
    unsigned service, method;
    int first_byte;  // -1: empty payload
};
std::vector<Seen> g_seen;
}  // namespace

void CommonAPI::SomeIP::Connection::handleProxyReceive(const std::shared_ptr<vsomeip::message> &m) {
    std::shared_ptr<vsomeip::payload> p = m->get_payload();
    g_seen.push_back({m->get_service(), m->get_method(), (p && p->get_length()) ? p->get_data()[0] : -1});
}

extern "C" __attribute__((visibility("default"))) int fake_capi_count() { return static_cast<int>(g_seen.size()); }
extern "C" __attribute__((visibility("default"))) void fake_capi_last(unsigned *service, unsigned *method, int *byte) {
    *service = g_seen.back().service;
    *method = g_seen.back().method;
    *byte = g_seen.back().first_byte;
}
