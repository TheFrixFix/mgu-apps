// SPDX-License-Identifier: GPL-3.0-or-later
// roller-remap helper: turns the roller's clicks, forwarded by the HMI hook, into volume steps.
//
// Each roller turn datagram (protocol.h) becomes one CommandControl.volumeStep(sink, clicks) request to the
// AudioManager (0xB020, instance 1, method 4): the call the center-console knob's own handler ends in
// (car-docs/steering-wheel-remap.md; car-tested as root on 2026-12-11, volume popup included). First a guard drops an
// implausible notification and limits an upward burst (guard.h, on_turn), logging what it held back at most once a
// second (log_guarded); then, with acceleration on, the clicks are scaled by how fast the roller turns (accel.h).
//
// With the mute on, a short press of the roller (press.h) becomes one setMainSinkSoundProperty(sink, {27, 1}) request
// (method 6): the call a short press of the knob ends in. It toggles the mute, so it is sent once per press and never
// again, whatever the answer. Turns are ignored while the roller is held down.
//
//   roller-remap-helper [--socket PATH] [--uid UID] [--sink ID] [--accel LEVEL] [--double] [--mute] [--control-stdin]
//                       [--verbose]
//
// --socket  where to listen (default /run/roller-remap/roller.sock, or $ROLLER_REMAP_SOCKET)
// --uid     owner of the socket, the only user (besides root) that may send to it: the HMI's (default 5000,
//           hmi_5000). -1 leaves it to the helper's own user
// --sink    the sink to step (default 1, MainSink, as the knob)
// --accel   off (default: exactly the clicks, as stage 1 on visit 4), low or medium (accel.h)
// --double  2 volume steps per click, with a gentler acceleration (accel.h); default 1 step per click
// --mute    a short press mutes and unmutes: listens for presses too (PATH.press, protocol.h); default off, and then
//           that socket doesn't exist, so the hook leaves the press to the HMI
// --control-stdin  read commands from stdin, one per line (the Automations backend's pipe): "accel LEVEL" changes the
//           level, "double on" / "double off" the steps per click and "mute on" / "mute off" the press, at once.
//           Without it stdin is never read (a hand run streamed over SSH must not eat the script). EOF stops the
//           reading, nothing else.
//
// Logs "acceleration LEVEL" at start and after each change (the backend reports it back as accelerationApplied), and
// "double steps on|off" and "press mutes on|off" likewise.
// Runs until SIGTERM or SIGINT, then removes its sockets. Logs to stderr.
//
// First of all it sets its own core-file limit to 1 byte (soft and hard). The head unit's core_pattern pipes every
// core dump to the crash handler, which restarts the whole head unit for a program not on its list; the kernel
// writes no piped core dump for a process whose RLIMIT_CORE is 1 (mgu-deploy's LimitCORE=1, research/docs/
// store-tool-lifecycle.md). So a crash of the helper, even run by hand over SSH, ends only the helper.
#include <vsomeip/vsomeip.hpp>  // vsomeip 3 API, the car's libvsomeip3.so.3 (3.1.34)

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <time.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include <atomic>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <thread>
#include <vector>

#include "accel.h"
#include "guard.h"
#include "press.h"
#include "protocol.h"

namespace {

constexpr vsomeip::service_t kCommandControl = 0xB020;
constexpr vsomeip::instance_t kInstance = 1;
constexpr vsomeip::major_version_t kMajor = 1;
constexpr vsomeip::method_t kVolumeStep = 4;
constexpr vsomeip::method_t kSetMainSinkSoundProperty = 6;
constexpr uint16_t kMuteProperty = 27;
constexpr uint16_t kMuteToggle = 1;

struct Options {
    std::string socket_path;
    long uid = 5000;
    uint16_t sink = 1;
    roller_remap::Accel accel = roller_remap::Accel::Off;
    bool double_steps = false;
    bool mute = false;
    bool control_stdin = false;
    bool verbose = false;
};

Options g_opt;
std::shared_ptr<vsomeip::application> g_app;
std::atomic<bool> g_available{false};
int g_stop_pipe[2] = {-1, -1};
// touched only by the socket thread (after main sets them up)
roller_remap::TurnGuard g_guard;
roller_remap::LogGate g_guard_log;
roller_remap::Accelerator g_accel;
roller_remap::PressTimer g_press;
int g_press_fd = -1;  // the presses' socket, open only while the mute is on

void logf(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    fputs("roller-remap-helper: ", stderr);
    vfprintf(stderr, fmt, ap);
    fputc('\n', stderr);
    va_end(ap);
}

[[noreturn]] void usage() {
    fprintf(stderr, "usage: roller-remap-helper [--socket PATH] [--uid UID] [--sink ID] [--accel off|low|medium]"
                    " [--double] [--mute] [--control-stdin] [--verbose]\n");
    exit(2);
}

bool parse(int argc, char **argv) {
    const char *env = getenv(roller_remap::kSocketEnv);
    g_opt.socket_path = env && *env ? env : roller_remap::kDefaultSocket;
    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        auto next = [&]() -> const char * {
            if (i + 1 >= argc) usage();
            return argv[++i];
        };
        if (a == "--socket") g_opt.socket_path = next();
        else if (a == "--uid") g_opt.uid = strtol(next(), nullptr, 10);
        else if (a == "--sink") g_opt.sink = static_cast<uint16_t>(strtoul(next(), nullptr, 0));
        else if (a == "--accel") {
            if (!roller_remap::accel_parse(next(), &g_opt.accel)) usage();
        } else if (a == "--double") g_opt.double_steps = true;
        else if (a == "--mute") g_opt.mute = true;
        else if (a == "--control-stdin") g_opt.control_stdin = true;
        else if (a == "--verbose" || a == "-v") g_opt.verbose = true;
        else usage();
    }
    return true;
}

// A listening socket at path: its folder made if missing, a stale socket replaced, owned by --uid, mode 0600.
int open_socket(const std::string &path) {
    sockaddr_un addr;
    memset(&addr, 0, sizeof addr);
    addr.sun_family = AF_UNIX;
    if (path.size() >= sizeof addr.sun_path) {
        logf("socket path too long: %s", path.c_str());
        return -1;
    }
    memcpy(addr.sun_path, path.data(), path.size());

    std::string::size_type slash = path.rfind('/');
    if (slash != std::string::npos && slash > 0) {
        std::string dir = path.substr(0, slash);
        if (mkdir(dir.c_str(), 0755) != 0 && errno != EEXIST) {
            logf("mkdir %s: %s", dir.c_str(), strerror(errno));
            return -1;
        }
    }
    int fd = socket(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        logf("socket: %s", strerror(errno));
        return -1;
    }
    unlink(path.c_str());
    if (bind(fd, reinterpret_cast<sockaddr *>(&addr), sizeof addr) != 0) {
        logf("bind %s: %s", path.c_str(), strerror(errno));
        close(fd);
        return -1;
    }
    if (g_opt.uid >= 0 && chown(path.c_str(), static_cast<uid_t>(g_opt.uid), static_cast<gid_t>(-1)) != 0)
        logf("chown %s to %ld: %s (only root can send)", path.c_str(), g_opt.uid, strerror(errno));
    chmod(path.c_str(), 0600);
    return fd;
}

int64_t now_ms() {
    timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return static_cast<int64_t>(ts.tv_sec) * 1000 + ts.tv_nsec / 1000000;
}

// One request to CommandControl, its arguments big-endian 16-bit words.
void send_request(vsomeip::method_t method, const std::vector<uint16_t> &words) {
    std::vector<vsomeip::byte_t> data;
    for (uint16_t w : words) {
        data.push_back(static_cast<vsomeip::byte_t>(w >> 8));
        data.push_back(static_cast<vsomeip::byte_t>(w));
    }
    std::shared_ptr<vsomeip::message> req = vsomeip::runtime::get()->create_request(false);
    req->set_service(kCommandControl);
    req->set_instance(kInstance);
    req->set_method(method);
    req->set_interface_version(kMajor);
    req->set_payload(vsomeip::runtime::get()->create_payload(data));
    g_app->send(req);
}

void volume_step(int clicks, int step_by) {
    if (!g_available) {
        logf("AudioManager CommandControl not available: %+d click(s) dropped", clicks);
        return;
    }
    const uint16_t sink = g_opt.sink;
    send_request(kVolumeStep, {sink, static_cast<uint16_t>(static_cast<int16_t>(step_by))});
    if (g_opt.verbose) {
        if (step_by == clicks) logf("volumeStep(%u, %+d) sent", sink, step_by);
        else logf("volumeStep(%u, %+d) sent (%+d click(s), %s)", sink, step_by, clicks,
                  step_by == clicks * g_accel.per_click() ? "doubled" : "accelerated");
    }
}

// Mutes, or unmutes: the call toggles, so nothing here may send it twice for one press.
void toggle_mute() {
    if (!g_available) {
        logf("AudioManager CommandControl not available: press dropped");
        return;
    }
    send_request(kSetMainSinkSoundProperty, {g_opt.sink, kMuteProperty, kMuteToggle});
    if (g_opt.verbose) logf("mute toggle sent");
}

void set_accel(roller_remap::Accel a) {
    g_accel.set(a, g_accel.double_steps());
    logf("acceleration %s", roller_remap::accel_name(a));
}

void set_double(bool on) {
    g_accel.set(g_accel.level(), on);
    logf("double steps %s", on ? "on" : "off");
}

void close_press_socket() {
    if (g_press_fd < 0) return;
    close(g_press_fd);
    g_press_fd = -1;
    unlink(roller_remap::press_socket(g_opt.socket_path).c_str());
}

// Opens or closes the presses' socket; an open press is forgotten either way.
void set_mute(bool on) {
    g_press.reset();
    if (!on) close_press_socket();
    else if (g_press_fd < 0) g_press_fd = open_socket(roller_remap::press_socket(g_opt.socket_path));
    logf("press mutes %s", g_press_fd >= 0 ? "on" : "off");
}

// One command line from the backend's pipe.
void on_command(const std::string &line) {
    roller_remap::Accel a;
    if (line.compare(0, 6, "accel ") == 0 && roller_remap::accel_parse(line.c_str() + 6, &a)) set_accel(a);
    else if (line == "double on" || line == "double off") set_double(line == "double on");
    else if (line == "mute on" || line == "mute off") set_mute(line == "mute on");
    else logf("ignored command: %.60s", line.c_str());
}

void on_response(const std::shared_ptr<vsomeip::message> &m) {
    const char *what = m->get_method() == kVolumeStep ? "volumeStep"
                       : m->get_method() == kSetMainSinkSoundProperty ? "mute toggle" : nullptr;
    if (!what) return;
    std::shared_ptr<vsomeip::payload> p = m->get_payload();
    // reply: am_Error_e, 1 byte; 0 = E_OK
    int err = (p && p->get_length() >= 1) ? p->get_data()[0] : -1;
    if (m->get_return_code() != vsomeip::return_code_e::E_OK || err != 0)
        logf("%s failed: SOME/IP return code %d, am_Error %d", what, static_cast<int>(m->get_return_code()), err);
    else if (g_opt.verbose)
        logf("%s E_OK", what);
}

void on_availability(vsomeip::service_t, vsomeip::instance_t, bool available) {
    g_available = available;
    logf("AudioManager CommandControl %s", available ? "available" : "not available");
}

// The value of the next datagram on fd if it is one of `event`'s, else -1.
int read_event(int fd, uint8_t event) {
    uint8_t d[16];
    ssize_t n = recv(fd, d, sizeof d, 0);
    if (n != roller_remap::kDatagramSize || d[0] != roller_remap::kMagic) {
        if (n >= 0) logf("ignored a datagram of %zd byte(s)", n);
        return -1;
    }
    return d[1] == event ? d[2] : -1;
}

void on_press(int value) {
    if (value == roller_remap::kPressDown) g_press.down(now_ms());
    else if (value == roller_remap::kPressUp && g_press.up(now_ms())) toggle_mute();
}

// Logs what the guard held back, at most once a second.
void log_guarded(int value, int clicks, const roller_remap::GuardedTurn &r, int64_t now) {
    int left_out = 0;
    if (!g_guard_log.allow(now, &left_out)) return;
    char more[48] = "";
    if (left_out > 0) snprintf(more, sizeof more, "; %d more not logged", left_out);
    if (r.verdict == roller_remap::TurnVerdict::Implausible)
        logf("turn ignored: value 0x%02x (%+d click(s)), more than %d%s", value, clicks, roller_remap::kMaxTurnClicks,
             more);
    else
        logf("turn limited: %+d click(s) passed as %+d, upward burst%s", clicks, r.clicks, more);
}

void on_turn(int value) {
    const int clicks = roller_remap::roller_clicks(static_cast<uint8_t>(value));
    const int64_t now = now_ms();
    if (clicks == 0 || g_press.held(now)) return;
    const roller_remap::GuardedTurn r = g_guard.check(clicks, now);
    if (r.verdict != roller_remap::TurnVerdict::Ok) log_guarded(value, clicks, r, now);
    if (r.clicks != 0) volume_step(r.clicks, g_accel.steps(r.clicks, now));
}

void socket_loop(int fd) {
    pollfd fds[4] = {{fd, POLLIN, 0}, {g_stop_pipe[0], POLLIN, 0}, {g_opt.control_stdin ? 0 : -1, POLLIN, 0},
                     {-1, POLLIN, 0}};
    std::string cmd;
    for (;;) {
        fds[3].fd = g_press_fd;  // "mute on|off" opens and closes it; poll ignores a negative fd
        if (poll(fds, 4, -1) < 0) {
            if (errno == EINTR) continue;
            logf("poll: %s", strerror(errno));
            return;
        }
        if (fds[1].revents) return;
        if (fds[2].fd >= 0 && fds[2].revents) {
            char b[256];
            ssize_t n = read(0, b, sizeof b);
            if (n <= 0) {
                if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
                fds[2].fd = -1;  // EOF or error: no more commands; poll ignores a negative fd
            } else {
                cmd.append(b, static_cast<size_t>(n));
                std::string::size_type nl;
                while ((nl = cmd.find('\n')) != std::string::npos) {
                    std::string line = cmd.substr(0, nl);
                    cmd.erase(0, nl + 1);
                    if (!line.empty() && line.back() == '\r') line.pop_back();
                    if (!line.empty()) on_command(line);
                }
                if (cmd.size() > 1024) cmd.clear();
            }
            continue;  // a command may have closed or reopened the press socket: poll again before the datagrams
        }
        // the press first: a turn that came with it is one made while held
        if (fds[3].revents & POLLIN) {
            const int v = read_event(g_press_fd, roller_remap::kEventPress);
            if (v >= 0) on_press(v);
        }
        if (fds[0].revents & POLLIN) {
            const int v = read_event(fd, roller_remap::kEventTurn);
            if (v >= 0) on_turn(v);
        }
    }
}

}  // namespace

int main(int argc, char **argv) {
    // before anything else can crash (see the header): no core dump, so no crash handler
    struct rlimit core = {1, 1};
    if (setrlimit(RLIMIT_CORE, &core) != 0) logf("setrlimit(RLIMIT_CORE, 1): %s", strerror(errno));
    parse(argc, argv);

    // SIGTERM/SIGINT are taken by one thread with sigwait; every other thread starts with them blocked.
    sigset_t sigs;
    sigemptyset(&sigs);
    sigaddset(&sigs, SIGTERM);
    sigaddset(&sigs, SIGINT);
    pthread_sigmask(SIG_BLOCK, &sigs, nullptr);
    signal(SIGPIPE, SIG_IGN);

    if (pipe2(g_stop_pipe, O_CLOEXEC) != 0) return 1;
    int fd = open_socket(g_opt.socket_path);
    if (fd < 0) return 1;

    g_app = vsomeip::runtime::get()->create_application("roller-remap");
    if (!g_app || !g_app->init()) {
        logf("vsomeip init failed");
        unlink(g_opt.socket_path.c_str());
        return 1;
    }
    g_app->register_availability_handler(kCommandControl, kInstance, on_availability, kMajor);
    g_app->register_message_handler(kCommandControl, kInstance, vsomeip::ANY_METHOD, on_response);
    g_app->request_service(kCommandControl, kInstance, kMajor, vsomeip::ANY_MINOR);

    std::thread sig_thread([&sigs] {
        int s = 0;
        sigwait(&sigs, &s);
        logf("stopping (signal %d)", s);
        if (write(g_stop_pipe[1], "x", 1) < 0) {}
        g_app->stop();
    });
    set_accel(g_opt.accel);
    set_double(g_opt.double_steps);
    set_mute(g_opt.mute);
    std::thread sock_thread(socket_loop, fd);
    logf("listening on %s, sink %u", g_opt.socket_path.c_str(), g_opt.sink);

    g_app->start();  // returns after stop(), or if vsomeip gives up on its own

    pthread_kill(sig_thread.native_handle(), SIGTERM);  // wakes the sigwait if no signal came
    sock_thread.join();
    sig_thread.join();
    close_press_socket();
    close(fd);
    unlink(g_opt.socket_path.c_str());
    logf("stopped");
    return 0;
}
