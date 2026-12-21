// SPDX-License-Identifier: GPL-3.0-or-later
// fake_audiomanager: offers the AudioManager's CommandControl (0xB020, instance 1, major 1) on the car's
// libvsomeip3 and prints each volumeStep request as "volumeStep <sink> <step>". Answers E_OK (am_Error 00).
// setMainSinkSoundProperty (method 6) as car-tested: {27, 1} toggles the mute ("muted <sink>" / "unmuted <sink>"),
// anything else is refused with E_UNKNOWN (01, "property refused").
//   fake_audiomanager            the service
//   fake_audiomanager --mute-silent   the mute call is carried out but never answered
//   fake_audiomanager --router   no service: only hosts vsomeip's routing (start it first), so the service
//                                can stop and start again in a test
// Runs until SIGTERM/SIGINT.
#include <vsomeip/vsomeip.hpp>  // vsomeip 3 API

#include <signal.h>

#include <cstdio>
#include <cstring>
#include <thread>

static std::shared_ptr<vsomeip::application> g_app;

int main(int argc, char **argv) {
    bool router = argc > 1 && strcmp(argv[1], "--router") == 0;
    bool mute_silent = argc > 1 && strcmp(argv[1], "--mute-silent") == 0;
    sigset_t sigs;
    sigemptyset(&sigs);
    sigaddset(&sigs, SIGTERM);
    sigaddset(&sigs, SIGINT);
    pthread_sigmask(SIG_BLOCK, &sigs, nullptr);

    g_app = vsomeip::runtime::get()->create_application(router ? "fake-router" : "fake-audiomanager");
    if (!g_app->init()) return 1;
    if (!router) {
        g_app->register_message_handler(0xB020, 1, 4, [](const std::shared_ptr<vsomeip::message> &m) {
            std::shared_ptr<vsomeip::payload> p = m->get_payload();
            if (p->get_length() == 4) {
                const vsomeip::byte_t *d = p->get_data();
                printf("volumeStep %u %d\n", (d[0] << 8) | d[1], static_cast<int16_t>((d[2] << 8) | d[3]));
            } else {
                printf("volumeStep bad-length %u\n", p->get_length());
            }
            fflush(stdout);
            std::shared_ptr<vsomeip::message> r = vsomeip::runtime::get()->create_response(m);
            vsomeip::byte_t ok = 0;
            r->set_payload(vsomeip::runtime::get()->create_payload(&ok, 1));
            g_app->send(r);
        });
        g_app->register_message_handler(0xB020, 1, 6, [mute_silent](const std::shared_ptr<vsomeip::message> &m) {
            static bool muted = false;
            std::shared_ptr<vsomeip::payload> p = m->get_payload();
            const vsomeip::byte_t *d = p->get_data();
            const bool toggle = p->get_length() == 6 && ((d[2] << 8) | d[3]) == 27 && ((d[4] << 8) | d[5]) == 1;
            if (toggle) {
                muted = !muted;
                printf("%s %u\n", muted ? "muted" : "unmuted", (d[0] << 8) | d[1]);
            } else {
                printf("property refused\n");
            }
            fflush(stdout);
            if (mute_silent) return;
            std::shared_ptr<vsomeip::message> r = vsomeip::runtime::get()->create_response(m);
            vsomeip::byte_t err = toggle ? 0 : 1;
            r->set_payload(vsomeip::runtime::get()->create_payload(&err, 1));
            g_app->send(r);
        });
        g_app->offer_service(0xB020, 1, 1, 1);
    }
    std::thread t([&sigs] {
        int s;
        sigwait(&sigs, &s);
        g_app->stop();
    });
    printf("%s up\n", router ? "router" : "audiomanager");
    fflush(stdout);
    g_app->start();
    pthread_kill(t.native_handle(), SIGTERM);
    t.join();
    return 0;
}
