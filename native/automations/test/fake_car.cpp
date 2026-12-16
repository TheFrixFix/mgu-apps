// SPDX-License-Identifier: GPL-3.0-or-later
// fake_car: a few of the car's SOME/IP services on the car's libvsomeip3, for easy_exit_test.sh. Its shapes follow
// the workspace's car-docs (vehicle-signals.md, seat-module.md), not any other program.
//
//   0x1531 inst 1    VehicleCondition: field 0x8002, eventgroup 2 (initial value 0a00011202 0a 02)
//   0xb519 inst 1    speed field 0x8008 and parking brake field 0x803e, both eventgroup 1; method 8 answers the
//                    speed (0000), method 9 answers with an error (E_NOT_OK)
//   0xf8a6 inst 128  the diagnostic gateway: method 1 answers 00000001 after the reply delay, then event 0x8001
//                    (eventgroup 1, a plain event) carries the unit's answer: the positive UDS answer to the request
//                    (SID + 0x40, then the request's data), framed as the gateway does
//
// Prints each request it gets, in the order it gets them: "req <svc> <inst> <method> <hex|->".
// Commands on stdin, one per line:
//   notify <svc> <inst> <event> <hex>   sets a field / sends an event
//   delay <ms>                          the gateway's method answer comes this late (default 20)
//   silent on|off                       the gateway answers nothing (neither the method nor the event)
//   stop <svc> <inst> / offer <svc> <inst>   stops / starts offering that service
// Runs until SIGTERM/SIGINT or EOF on stdin.
#include <vsomeip/vsomeip.hpp>  // vsomeip 3 API

#include <signal.h>

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace {

std::shared_ptr<vsomeip::application> g_app;
std::atomic<int> g_delay_ms{20};
std::atomic<bool> g_silent{false};
std::mutex g_out;

struct Event { vsomeip::event_t id; vsomeip::eventgroup_t eg; vsomeip::event_type_e type; const char *initial; };
struct Service { vsomeip::service_t svc; vsomeip::instance_t inst; std::vector<Event> events; };

const Service kServices[] = {
    {0x1531, 1, {{0x8002, 2, vsomeip::event_type_e::ET_FIELD, "0a000112020a02"}}},
    {0xb519, 1, {{0x8008, 1, vsomeip::event_type_e::ET_FIELD, "0000"}, {0x803e, 1, vsomeip::event_type_e::ET_FIELD, "00"}}},
    {0xf8a6, 128, {{0x8001, 1, vsomeip::event_type_e::ET_EVENT, nullptr}}},
};

std::vector<vsomeip::byte_t> unhex(const std::string &h) {
    std::vector<vsomeip::byte_t> b;
    for (size_t i = 0; i + 1 < h.size(); i += 2) b.push_back(static_cast<vsomeip::byte_t>(strtoul(h.substr(i, 2).c_str(), nullptr, 16)));
    return b;
}
std::string hex(const vsomeip::byte_t *d, size_t n) {
    std::string s;
    char b[3];
    for (size_t i = 0; i < n; ++i) { snprintf(b, sizeof b, "%02x", d[i]); s += b; }
    return s.empty() ? "-" : s;
}
void say(const std::string &line) {
    std::lock_guard<std::mutex> l(g_out);
    printf("%s\n", line.c_str());
    fflush(stdout);
}

void notify(vsomeip::service_t s, vsomeip::instance_t i, vsomeip::event_t e, const std::vector<vsomeip::byte_t> &d) {
    g_app->notify(s, i, e, vsomeip::runtime::get()->create_payload(d), true);
}

void offer(const Service &s) {
    for (const Event &e : s.events) {
        g_app->offer_event(s.svc, s.inst, e.id, {e.eg}, e.type);
        if (e.initial) notify(s.svc, s.inst, e.id, unhex(e.initial));
    }
    g_app->offer_service(s.svc, s.inst, 1, 0);
}

// The gateway's event for a request F2 <unit> <SID> 00 <n u16> <n u32> <data n> 00 (data from byte 10): <u32 len> f0 f2 71 01 0f 0b
// <unit> 00 <uds len> <SID+0x40> <data>
std::vector<vsomeip::byte_t> gateway_answer(const std::vector<vsomeip::byte_t> &req) {
    std::vector<vsomeip::byte_t> uds;
    if (req.size() >= 9) {
        uds.push_back(static_cast<vsomeip::byte_t>(req[2] + 0x40));
        for (size_t k = 10; k + 1 < req.size(); ++k) uds.push_back(req[k]);
    }
    std::vector<vsomeip::byte_t> body = {0xf0, 0xf2, 0x71, 0x01, 0x0f, 0x0b, req.size() > 1 ? req[1] : vsomeip::byte_t(0), 0x00,
                                         static_cast<vsomeip::byte_t>(uds.size())};
    body.insert(body.end(), uds.begin(), uds.end());
    uint32_t n = static_cast<uint32_t>(body.size());
    std::vector<vsomeip::byte_t> out = {static_cast<vsomeip::byte_t>(n >> 24), static_cast<vsomeip::byte_t>(n >> 16),
                                        static_cast<vsomeip::byte_t>(n >> 8), static_cast<vsomeip::byte_t>(n)};
    out.insert(out.end(), body.begin(), body.end());
    return out;
}

void on_request(const std::shared_ptr<vsomeip::message> &m) {
    std::shared_ptr<vsomeip::payload> p = m->get_payload();
    std::vector<vsomeip::byte_t> data(p->get_data(), p->get_data() + p->get_length());
    char b[64];
    snprintf(b, sizeof b, "req 0x%04x %u %u ", m->get_service(), m->get_instance(), m->get_method());
    say(b + hex(data.data(), data.size()));
    std::shared_ptr<vsomeip::message> r = vsomeip::runtime::get()->create_response(m);
    if (m->get_service() == 0xb519) {
        if (m->get_method() == 9) {
            r->set_message_type(vsomeip::message_type_e::MT_ERROR);
            r->set_return_code(vsomeip::return_code_e::E_NOT_OK);
        } else {
            r->set_payload(vsomeip::runtime::get()->create_payload(unhex("0000")));
        }
        g_app->send(r);
        return;
    }
    if (g_silent) return;
    // the gateway: answer the method after the delay, then the unit's answer as the event (off the dispatcher)
    int delay = g_delay_ms;
    std::thread([r, data, delay] {
        std::this_thread::sleep_for(std::chrono::milliseconds(delay));
        r->set_payload(vsomeip::runtime::get()->create_payload(unhex("00000001")));
        g_app->send(r);
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
        notify(0xf8a6, 128, 0x8001, gateway_answer(data));
    }).detach();
}

const Service *find(unsigned long s, unsigned long i) {
    for (const Service &x : kServices)
        if (x.svc == s && x.inst == i) return &x;
    return nullptr;
}

void commands() {
    std::string line;
    while (std::getline(std::cin, line)) {
        std::istringstream in(line);
        std::string cmd, a, b, c, d;
        in >> cmd >> a >> b >> c >> d;
        unsigned long s = strtoul(a.c_str(), nullptr, 0), i = strtoul(b.c_str(), nullptr, 0);
        if (cmd == "notify") notify(static_cast<vsomeip::service_t>(s), static_cast<vsomeip::instance_t>(i),
                                    static_cast<vsomeip::event_t>(strtoul(c.c_str(), nullptr, 0)), unhex(d));
        else if (cmd == "delay") g_delay_ms = atoi(a.c_str());
        else if (cmd == "silent") g_silent = a == "on";
        else if (cmd == "stop" && find(s, i)) g_app->stop_offer_service(static_cast<vsomeip::service_t>(s), static_cast<vsomeip::instance_t>(i), 1, 0);
        else if (cmd == "offer" && find(s, i)) offer(*find(s, i));
        else { say("bad command: " + line); continue; }
        say("done " + line);
    }
    g_app->stop();
}

}  // namespace

int main() {
    sigset_t sigs;
    sigemptyset(&sigs);
    sigaddset(&sigs, SIGTERM);
    sigaddset(&sigs, SIGINT);
    pthread_sigmask(SIG_BLOCK, &sigs, nullptr);

    g_app = vsomeip::runtime::get()->create_application("fake-car");
    if (!g_app->init()) return 1;
    for (const Service &s : kServices) {
        g_app->register_message_handler(s.svc, s.inst, vsomeip::ANY_METHOD, on_request);
        offer(s);
    }
    std::thread t([&sigs] {
        int s;
        sigwait(&sigs, &s);
        g_app->stop();
    });
    std::thread cmd(commands);
    cmd.detach();
    say("car up");
    g_app->start();
    pthread_kill(t.native_handle(), SIGTERM);
    t.join();
    return 0;
}
