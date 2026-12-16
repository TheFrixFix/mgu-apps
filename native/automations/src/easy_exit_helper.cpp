// SPDX-License-Identifier: GPL-3.0-or-later
// easy-exit-helper: easy exit's car helper, our own SOME/IP transport (vsomeip 3, the car's libvsomeip3.so.3). The
// Automations backend runs it while easy exit is on and speaks the line protocol of docs/automations-protocol.md
// ("Easy exit: the helper's line protocol"): requests on stdin, answers and events on stdout, one per line; logs on
// stderr. It only carries messages: what they mean (signals, the seat module's frames, the state machine) is the
// backend's (tools/automations/lib/easy-exit/).
//
//   sub <id> <svc> <inst> <major> <eventgroup> <event>...      -> ok <id>, then the fields' values as events
//                                                                  | error <id> <text>
//   call <id> <svc> <inst> <method> <major> <hex|-> [urgent]   -> ok <id> <hex|-> | error <id> <text>
//   (unasked)  ev <svc> <event> <hex|->    an event;   up <svc> <inst> / down <svc> <inst>   a service came / went
//
// Holding: at most one call per method (service, instance, method) is out at a time; the next waits for its answer
// (the diagnostic gateway carries one request at a time). A call to a service not yet seen waits for it up to
// --service-wait. An urgent call (a STOP) goes out at once, before every call still held, beside the one out.
// A call not answered within --call-timeout fails (`error <id> no reply`); a service that goes fails its calls
// (`error <id> service 0xf8a6.128 lost`, or `... not there` for one held), and the subscriptions come back by
// themselves when it returns (vsomeip subscribes again; the fields' values follow as events).
//
//   easy-exit-helper [--name NAME] [--call-timeout MS] [--service-wait MS] [--verbose]
//
// --name          the vsomeip application name (default easy-exit)
// --call-timeout  how long a call may go unanswered (default 3000)
// --service-wait  how long a call waits for a service not yet seen (default 2000)
// --verbose       log every line in and out
//
// Runs until SIGTERM, SIGINT or EOF on stdin (the backend gone). First of all it sets its own core-file limit to 1
// byte, as roller-remap-helper does (helper.cpp has why): a crash ends only the helper, never the head unit.
//
// Written from the protocol doc and the workspace's car measurements; nothing in it comes from Comfort's helper.
#include <vsomeip/vsomeip.hpp>  // vsomeip 3 API, the car's libvsomeip3.so.3 (3.1.34)

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <string.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <condition_variable>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <list>
#include <map>
#include <mutex>
#include <set>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace {

struct Options {
    std::string name = "easy-exit";
    int64_t call_timeout_ms = 3000;
    int64_t service_wait_ms = 2000;
    bool verbose = false;
};

typedef std::pair<vsomeip::service_t, vsomeip::instance_t> SvcKey;
constexpr vsomeip::eventgroup_t kAnyEventgroup = 0xFFFF;  // "match by event" in answer_sub

struct Call {
    unsigned long id;
    vsomeip::service_t svc;
    vsomeip::instance_t inst;
    vsomeip::method_t method;
    vsomeip::major_version_t major;
    std::vector<vsomeip::byte_t> data;
    bool urgent;
    vsomeip::session_t session = 0;
    int64_t deadline = 0;  // held: the end of the wait for its service; out: the end of the wait for its answer
};

struct Sub {
    unsigned long id;
    vsomeip::service_t svc;
    vsomeip::instance_t inst;
    vsomeip::eventgroup_t eg;
    std::set<vsomeip::event_t> events;
    bool answered = false;
};

struct Service {
    int available = -1;  // -1 not seen yet, 0 gone, 1 there
};

Options g_opt;
std::shared_ptr<vsomeip::application> g_app;
int g_stop_pipe[2] = {-1, -1};
std::atomic<bool> g_ending{false};  // set once vsomeip has stopped: the signal thread is then woken, not signalled
int g_wake_pipe[2] = {-1, -1};  // wakes the stdin thread to look at the deadlines again

std::recursive_mutex g_mu;  // everything below
std::map<SvcKey, Service> g_services;
std::list<Call> g_held;  // in arrival order
std::list<Call> g_out;   // sent, not answered yet
std::vector<Sub> g_subs;
bool g_registered = false;
std::condition_variable_any g_registered_cv;

std::mutex g_stdout_mu;

void logf(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    fputs("easy-exit-helper: ", stderr);
    vfprintf(stderr, fmt, ap);
    fputc('\n', stderr);
    va_end(ap);
}

// One line to the backend.
void say(const std::string &line) {
    {
        std::lock_guard<std::mutex> l(g_stdout_mu);
        fputs(line.c_str(), stdout);
        fputc('\n', stdout);
        fflush(stdout);
    }
    if (g_opt.verbose) logf("> %s", line.c_str());
}

std::string fmt(const char *f, ...) {
    char b[256];
    va_list ap;
    va_start(ap, f);
    vsnprintf(b, sizeof b, f, ap);
    va_end(ap);
    return b;
}

std::string hex(const vsomeip::byte_t *d, size_t n) {
    static const char kDigits[] = "0123456789abcdef";
    if (n == 0) return "-";
    std::string s;
    s.reserve(2 * n);
    for (size_t i = 0; i < n; ++i) {
        s += kDigits[d[i] >> 4];
        s += kDigits[d[i] & 15];
    }
    return s;
}

std::string svc_name(vsomeip::service_t s, vsomeip::instance_t i) { return fmt("0x%04x.%u", s, i); }

int64_t now_ms() {
    timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return static_cast<int64_t>(ts.tv_sec) * 1000 + ts.tv_nsec / 1000000;
}

void wake() {
    if (write(g_wake_pipe[1], "w", 1) < 0) {}  // a full pipe is awake already
}

[[noreturn]] void usage() {
    fprintf(stderr, "usage: easy-exit-helper [--name NAME] [--call-timeout MS] [--service-wait MS] [--verbose]\n");
    exit(2);
}

void parse_args(int argc, char **argv) {
    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        auto next = [&]() -> const char * {
            if (i + 1 >= argc) usage();
            return argv[++i];
        };
        if (a == "--name") g_opt.name = next();
        else if (a == "--call-timeout") g_opt.call_timeout_ms = strtol(next(), nullptr, 10);
        else if (a == "--service-wait") g_opt.service_wait_ms = strtol(next(), nullptr, 10);
        else if (a == "--verbose" || a == "-v") g_opt.verbose = true;
        else usage();
    }
    if (g_opt.call_timeout_ms <= 0 || g_opt.service_wait_ms < 0) usage();
}

// ---- services

void on_availability(vsomeip::service_t s, vsomeip::instance_t i, bool available);

// Asks vsomeip for the service once; its availability then comes to on_availability.
Service &service(vsomeip::service_t s, vsomeip::instance_t i, vsomeip::major_version_t major) {
    SvcKey k(s, i);
    auto it = g_services.find(k);
    if (it != g_services.end()) return it->second;
    Service &v = g_services[k];
    g_app->register_availability_handler(s, i, on_availability, vsomeip::ANY_MAJOR);
    g_app->request_service(s, i, major, vsomeip::ANY_MINOR);
    return v;
}

// ---- calls

void fail(const Call &c, const std::string &why) { say(fmt("error %lu ", c.id) + why); }

void send_now(Call c) {
    std::shared_ptr<vsomeip::message> req = vsomeip::runtime::get()->create_request(false);
    req->set_service(c.svc);
    req->set_instance(c.inst);
    req->set_method(c.method);
    req->set_interface_version(c.major);
    req->set_payload(vsomeip::runtime::get()->create_payload(c.data));
    g_app->send(req);  // sets the request's session
    c.session = req->get_session();
    c.deadline = now_ms() + g_opt.call_timeout_ms;
    wake();
    if (g_opt.verbose) logf("sent %lu: %s method %u session %u%s", c.id, svc_name(c.svc, c.inst).c_str(), c.method,
                            c.session, c.urgent ? " (urgent)" : "");
    g_out.push_back(c);
}

bool same_method(const Call &a, const Call &b) { return a.svc == b.svc && a.inst == b.inst && a.method == b.method; }

// Sends what may go now: urgent calls first, then each held call whose method has none out (in arrival order); fails
// calls whose service is gone or did not come in time.
void pump() {
    int64_t now = now_ms();
    for (int urgent_pass = 1; urgent_pass >= 0; --urgent_pass) {
        for (auto it = g_held.begin(); it != g_held.end();) {
            Call &c = *it;
            if (c.urgent != (urgent_pass == 1)) { ++it; continue; }
            int avail = g_services[SvcKey(c.svc, c.inst)].available;
            if (avail == 0 || (avail < 0 && now >= c.deadline)) {
                fail(c, "service " + svc_name(c.svc, c.inst) + " not there");
                it = g_held.erase(it);
                continue;
            }
            if (avail < 0) { ++it; continue; }
            bool busy = false;
            if (!c.urgent) {
                for (const Call &o : g_out) if (!o.urgent && same_method(o, c)) busy = true;
                for (auto e = g_held.begin(); e != it && !busy; ++e) if (!e->urgent && same_method(*e, c)) busy = true;
            }
            if (busy) { ++it; continue; }
            send_now(c);
            it = g_held.erase(it);
        }
    }
}

void expire() {
    int64_t now = now_ms();
    for (auto it = g_out.begin(); it != g_out.end();) {
        if (now >= it->deadline) {
            fail(*it, "no reply");
            it = g_out.erase(it);
        } else {
            ++it;
        }
    }
    pump();
}

// The time of the next deadline, or -1.
int64_t next_deadline() {
    int64_t t = -1;
    for (const Call &c : g_out) if (t < 0 || c.deadline < t) t = c.deadline;
    for (const Call &c : g_held)
        if (g_services[SvcKey(c.svc, c.inst)].available < 0 && (t < 0 || c.deadline < t)) t = c.deadline;
    return t;
}

void on_response(const std::shared_ptr<vsomeip::message> &m) {
    for (auto it = g_out.begin(); it != g_out.end(); ++it) {
        if (it->svc != m->get_service() || it->inst != m->get_instance() || it->method != m->get_method() ||
            it->session != m->get_session())
            continue;
        if (m->get_message_type() == vsomeip::message_type_e::MT_RESPONSE &&
            m->get_return_code() == vsomeip::return_code_e::E_OK) {
            std::shared_ptr<vsomeip::payload> p = m->get_payload();
            say(fmt("ok %lu ", it->id) + (p ? hex(p->get_data(), p->get_length()) : "-"));
        } else {
            fail(*it, fmt("return code 0x%02x", static_cast<unsigned>(m->get_return_code())));
        }
        g_out.erase(it);
        pump();
        return;
    }
    if (g_opt.verbose) logf("an answer nobody waits for: %s method %u session %u",
                            svc_name(m->get_service(), m->get_instance()).c_str(), m->get_method(), m->get_session());
}

// ---- subscriptions

void answer_sub(vsomeip::service_t s, vsomeip::instance_t i, vsomeip::eventgroup_t eg, vsomeip::event_t ev, uint16_t error) {
    for (Sub &sub : g_subs) {
        if (sub.answered || sub.svc != s || sub.inst != i) continue;
        if (eg != kAnyEventgroup ? sub.eg != eg : !sub.events.count(ev)) continue;
        sub.answered = true;
        if (error == 0) say(fmt("ok %lu", sub.id));
        else say(fmt("error %lu subscription refused (0x%02x)", sub.id, error));
    }
}

void on_message(const std::shared_ptr<vsomeip::message> &m) {
    std::lock_guard<std::recursive_mutex> l(g_mu);
    vsomeip::message_type_e t = m->get_message_type();
    if (t == vsomeip::message_type_e::MT_NOTIFICATION) {
        // a value before the subscription's acknowledgement also says it is subscribed
        answer_sub(m->get_service(), m->get_instance(), kAnyEventgroup, m->get_method(), 0);
        std::shared_ptr<vsomeip::payload> p = m->get_payload();
        say(fmt("ev 0x%04x 0x%04x ", m->get_service(), m->get_method()) + (p ? hex(p->get_data(), p->get_length()) : "-"));
    } else if (t == vsomeip::message_type_e::MT_RESPONSE || t == vsomeip::message_type_e::MT_ERROR) {
        on_response(m);
    }
}

void on_availability(vsomeip::service_t s, vsomeip::instance_t i, bool available) {
    std::lock_guard<std::recursive_mutex> l(g_mu);
    Service &v = g_services[SvcKey(s, i)];
    int was = v.available;
    if (was == (available ? 1 : 0)) return;
    v.available = available ? 1 : 0;
    if (was < 0 && !available) return;  // vsomeip's first word on a service it hasn't found yet: nothing went
    logf("service %s %s", svc_name(s, i).c_str(), available ? "there" : "gone");
    say(fmt("%s 0x%04x %u", available ? "up" : "down", s, i));
    if (!available) {
        for (auto it = g_out.begin(); it != g_out.end();) {
            if (it->svc == s && it->inst == i) {
                fail(*it, "service " + svc_name(s, i) + " lost");
                it = g_out.erase(it);
            } else {
                ++it;
            }
        }
    }
    pump();
}

// ---- requests from the backend

bool number(const std::string &w, unsigned long max, unsigned long *out) {
    if (w.empty()) return false;
    char *end = nullptr;
    errno = 0;
    unsigned long v = strtoul(w.c_str(), &end, 0);
    if (errno || *end || v > max || w[0] == '-') return false;
    *out = v;
    return true;
}

bool parse_hex(const std::string &w, std::vector<vsomeip::byte_t> *out) {
    if (w == "-") return true;
    if (w.empty() || w.size() % 2) return false;
    for (size_t i = 0; i < w.size(); i += 2) {
        unsigned long v;
        char *end = nullptr;
        std::string b = w.substr(i, 2);
        if (!isxdigit(static_cast<unsigned char>(b[0])) || !isxdigit(static_cast<unsigned char>(b[1]))) return false;
        v = strtoul(b.c_str(), &end, 16);
        out->push_back(static_cast<vsomeip::byte_t>(v));
    }
    return true;
}

void on_line(const std::string &line) {
    if (g_opt.verbose) logf("< %s", line.c_str());
    std::istringstream in(line);
    std::vector<std::string> w;
    std::string x;
    while (in >> x) w.push_back(x);
    if (w.empty()) return;
    unsigned long id = 0;
    if (w.size() < 2 || w[1].find_first_not_of("0123456789") != std::string::npos || !number(w[1], 0xffffffffUL, &id)) {
        logf("ignored a line without an id: %.80s", line.c_str());
        return;
    }
    std::lock_guard<std::recursive_mutex> l(g_mu);
    unsigned long s, i, a, b;
    if (w[0] == "sub") {
        // sub <id> <svc> <inst> <major> <eventgroup> <event>...
        Sub sub;
        sub.id = id;
        bool good = w.size() >= 7 && number(w[2], 0xffff, &s) && number(w[3], 0xffff, &i) && number(w[4], 0xff, &a) &&
                    number(w[5], 0xffff, &b);
        for (size_t k = 6; good && k < w.size(); ++k) {
            unsigned long e;
            good = number(w[k], 0xffff, &e);
            sub.events.insert(static_cast<vsomeip::event_t>(e));
        }
        if (!good) { say(fmt("error %lu bad sub: ", id) + line.substr(0, 80)); return; }
        sub.svc = static_cast<vsomeip::service_t>(s);
        sub.inst = static_cast<vsomeip::instance_t>(i);
        sub.eg = static_cast<vsomeip::eventgroup_t>(b);
        g_subs.push_back(sub);
        service(sub.svc, sub.inst, static_cast<vsomeip::major_version_t>(a));
        for (vsomeip::event_t e : sub.events)
            g_app->request_event(sub.svc, sub.inst, e, {sub.eg}, vsomeip::event_type_e::ET_FIELD);
        g_app->register_subscription_status_handler(
            sub.svc, sub.inst, sub.eg, vsomeip::ANY_EVENT,
            [](vsomeip::service_t s2, vsomeip::instance_t i2, vsomeip::eventgroup_t eg2, vsomeip::event_t e2, uint16_t err) {
                std::lock_guard<std::recursive_mutex> l2(g_mu);
                answer_sub(s2, i2, eg2, e2, err);
            });
        g_app->subscribe(sub.svc, sub.inst, sub.eg, static_cast<vsomeip::major_version_t>(a));
        return;
    }
    if (w[0] == "call") {
        // call <id> <svc> <inst> <method> <major> <hex|-> [urgent]
        unsigned long major;
        Call c;
        c.id = id;
        bool good = (w.size() == 7 || (w.size() == 8 && w[7] == "urgent")) && number(w[2], 0xffff, &s) &&
                    number(w[3], 0xffff, &i) && number(w[4], 0xffff, &a) && number(w[5], 0xff, &major) &&
                    parse_hex(w[6], &c.data);
        if (!good) { say(fmt("error %lu bad call: ", id) + line.substr(0, 80)); return; }
        c.svc = static_cast<vsomeip::service_t>(s);
        c.inst = static_cast<vsomeip::instance_t>(i);
        c.method = static_cast<vsomeip::method_t>(a);
        c.major = static_cast<vsomeip::major_version_t>(major);
        c.urgent = w.size() == 8;
        c.deadline = now_ms() + g_opt.service_wait_ms;
        service(c.svc, c.inst, c.major);
        if (c.urgent) g_held.push_front(c);
        else g_held.push_back(c);
        pump();
        return;
    }
    say(fmt("error %lu unknown request: ", id) + w[0].substr(0, 20));
}

// Reads stdin until EOF or a stop; checks the call deadlines between lines.
void stdin_loop() {
    {
        std::unique_lock<std::recursive_mutex> l(g_mu);
        g_registered_cv.wait(l, [] { return g_registered; });
    }
    pollfd fds[3] = {{0, POLLIN, 0}, {g_stop_pipe[0], POLLIN, 0}, {g_wake_pipe[0], POLLIN, 0}};
    std::string buf;
    for (;;) {
        int timeout = -1;
        {
            std::lock_guard<std::recursive_mutex> l(g_mu);
            expire();
            int64_t t = next_deadline();
            if (t >= 0) timeout = static_cast<int>(std::max<int64_t>(0, t - now_ms()) + 1);
            // availability changes may add deadlines (a held call); look again at least every second then
            if (!g_held.empty() && (timeout < 0 || timeout > 1000)) timeout = 1000;
        }
        int r = poll(fds, 3, timeout);
        if (r < 0) {
            if (errno == EINTR) continue;
            logf("poll: %s", strerror(errno));
            break;
        }
        if (fds[1].revents) return;
        if (fds[2].revents) {
            char d[64];
            if (read(g_wake_pipe[0], d, sizeof d) < 0) {}
        }
        if (!fds[0].revents) continue;
        char b[4096];
        ssize_t n = read(0, b, sizeof b);
        if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        if (n <= 0) {
            logf("stdin closed: stopping");
            break;
        }
        buf.append(b, static_cast<size_t>(n));
        std::string::size_type nl;
        while ((nl = buf.find('\n')) != std::string::npos) {
            std::string line = buf.substr(0, nl);
            buf.erase(0, nl + 1);
            if (!line.empty() && line.back() == '\r') line.pop_back();
            if (!line.empty()) on_line(line);
        }
        if (buf.size() > 65536) {
            logf("a line over 64 KiB: dropped");
            buf.clear();
        }
    }
    g_app->stop();
}

}  // namespace

int main(int argc, char **argv) {
    // before anything else can crash: no core dump, so no crash handler (roller-remap's helper.cpp has why)
    struct rlimit core = {1, 1};
    if (setrlimit(RLIMIT_CORE, &core) != 0) logf("setrlimit(RLIMIT_CORE, 1): %s", strerror(errno));
    parse_args(argc, argv);

    sigset_t sigs;
    sigemptyset(&sigs);
    sigaddset(&sigs, SIGTERM);
    sigaddset(&sigs, SIGINT);
    pthread_sigmask(SIG_BLOCK, &sigs, nullptr);
    signal(SIGPIPE, SIG_IGN);
    if (pipe2(g_stop_pipe, O_CLOEXEC) != 0 || pipe2(g_wake_pipe, O_CLOEXEC | O_NONBLOCK) != 0) return 1;

    g_app = vsomeip::runtime::get()->create_application(g_opt.name);
    if (!g_app || !g_app->init()) {
        logf("vsomeip init failed");
        return 1;
    }
    g_app->register_state_handler([](vsomeip::state_type_e st) {
        std::lock_guard<std::recursive_mutex> l(g_mu);
        bool reg = st == vsomeip::state_type_e::ST_REGISTERED;
        logf("%s", reg ? "registered" : "deregistered");
        if (reg) g_registered = true;
        g_registered_cv.notify_all();
    });
    g_app->register_message_handler(vsomeip::ANY_SERVICE, vsomeip::ANY_INSTANCE, vsomeip::ANY_METHOD, on_message);

    std::thread sig_thread([&sigs] {
        int s = 0;
        sigwait(&sigs, &s);
        if (g_ending) return;
        logf("stopping (signal %d)", s);
        if (write(g_stop_pipe[1], "x", 1) < 0) {}
        g_app->stop();
    });
    std::thread in_thread(stdin_loop);

    g_app->start();  // returns after stop(), or if vsomeip gives up on its own

    {
        std::lock_guard<std::recursive_mutex> l(g_mu);
        g_registered = true;  // lets a stdin thread still waiting for the registration run, and see the stop
        g_registered_cv.notify_all();
    }
    if (write(g_stop_pipe[1], "x", 1) < 0) {}
    g_ending = true;
    pthread_kill(sig_thread.native_handle(), SIGTERM);  // wakes the sigwait if no signal came
    in_thread.join();
    sig_thread.join();
    logf("stopped");
    return 0;
}
