// SPDX-License-Identifier: GPL-3.0-or-later
// roller-remap helper: turns the roller's clicks, forwarded by the HMI hook, into volume steps.
//
// Each roller turn datagram (protocol.h) becomes one CommandControl.volumeStep(sink, clicks) request to the
// AudioManager (0xB020, instance 1, method 4): the call the center-console knob's own handler ends in
// (car-docs/steering-wheel-remap.md; car-tested as root on 2026-12-11, volume popup included). With acceleration on,
// the clicks are first scaled by how fast the roller turns (accel.h).
//
//   roller-remap-helper [--socket PATH] [--uid UID] [--sink ID] [--accel LEVEL] [--double] [--control-stdin] [--verbose]
//
// --socket  where to listen (default /run/roller-remap/roller.sock, or $ROLLER_REMAP_SOCKET)
// --uid     owner of the socket, the only user (besides root) that may send to it: the HMI's (default 5000,
//           hmi_5000). -1 leaves it to the helper's own user
// --sink    the sink to step (default 1, MainSink, as the knob)
// --accel   off (default: exactly the clicks, as stage 1 on visit 4), low or medium (accel.h)
// --double  2 volume steps per click, with a gentler acceleration (accel.h); default 1 step per click
// --control-stdin  read commands from stdin, one per line (the Automations backend's pipe): "accel LEVEL" changes the
//           level and "double on" / "double off" the steps per click, at once. Without it stdin is never read (a hand
//           run streamed over SSH must not eat the script). EOF stops the reading, nothing else.
//
// Logs "acceleration LEVEL" at start and after each change (the backend reports it back as accelerationApplied), and
// "double steps on|off" likewise.
// Runs until SIGTERM or SIGINT, then removes its socket. Logs to stderr.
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
#include "protocol.h"

namespace {

constexpr vsomeip::service_t kCommandControl = 0xB020;
constexpr vsomeip::instance_t kInstance = 1;
constexpr vsomeip::major_version_t kMajor = 1;
constexpr vsomeip::method_t kVolumeStep = 4;

struct Options {
    std::string socket_path;
    long uid = 5000;
    uint16_t sink = 1;
    roller_remap::Accel accel = roller_remap::Accel::Off;
    bool double_steps = false;
    bool control_stdin = false;
    bool verbose = false;
};

Options g_opt;
std::shared_ptr<vsomeip::application> g_app;
std::atomic<bool> g_available{false};
int g_stop_pipe[2] = {-1, -1};
roller_remap::Accelerator g_accel;  // touched only by the socket thread (after main sets it up)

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
                    " [--double] [--control-stdin] [--verbose]\n");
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
        else if (a == "--control-stdin") g_opt.control_stdin = true;
        else if (a == "--verbose" || a == "-v") g_opt.verbose = true;
        else usage();
    }
    return true;
}

// The listening socket: its folder made if missing, a stale socket replaced, owned by --uid, mode 0600.
int open_socket() {
    const std::string &path = g_opt.socket_path;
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

void volume_step(int clicks, int step_by) {
    if (!g_available) {
        logf("AudioManager CommandControl not available: %+d click(s) dropped", clicks);
        return;
    }
    const uint16_t sink = g_opt.sink;
    const uint16_t step = static_cast<uint16_t>(static_cast<int16_t>(step_by));
    std::vector<vsomeip::byte_t> data = {static_cast<vsomeip::byte_t>(sink >> 8), static_cast<vsomeip::byte_t>(sink),
                                         static_cast<vsomeip::byte_t>(step >> 8), static_cast<vsomeip::byte_t>(step)};
    std::shared_ptr<vsomeip::message> req = vsomeip::runtime::get()->create_request(false);
    req->set_service(kCommandControl);
    req->set_instance(kInstance);
    req->set_method(kVolumeStep);
    req->set_interface_version(kMajor);
    req->set_payload(vsomeip::runtime::get()->create_payload(data));
    g_app->send(req);
    if (g_opt.verbose) {
        if (step_by == clicks) logf("volumeStep(%u, %+d) sent", sink, step_by);
        else logf("volumeStep(%u, %+d) sent (%+d click(s), %s)", sink, step_by, clicks,
                  step_by == clicks * g_accel.per_click() ? "doubled" : "accelerated");
    }
}

void set_accel(roller_remap::Accel a) {
    g_accel.set(a, g_accel.double_steps());
    logf("acceleration %s", roller_remap::accel_name(a));
}

void set_double(bool on) {
    g_accel.set(g_accel.level(), on);
    logf("double steps %s", on ? "on" : "off");
}

// One command line from the backend's pipe.
void on_command(const std::string &line) {
    roller_remap::Accel a;
    if (line.compare(0, 6, "accel ") == 0 && roller_remap::accel_parse(line.c_str() + 6, &a)) set_accel(a);
    else if (line == "double on" || line == "double off") set_double(line == "double on");
    else logf("ignored command: %.60s", line.c_str());
}

void on_response(const std::shared_ptr<vsomeip::message> &m) {
    if (m->get_method() != kVolumeStep) return;
    std::shared_ptr<vsomeip::payload> p = m->get_payload();
    // reply: am_Error_e, 1 byte; 0 = E_OK
    int err = (p && p->get_length() >= 1) ? p->get_data()[0] : -1;
    if (m->get_return_code() != vsomeip::return_code_e::E_OK || err != 0)
        logf("volumeStep failed: SOME/IP return code %d, am_Error %d", static_cast<int>(m->get_return_code()), err);
    else if (g_opt.verbose)
        logf("volumeStep E_OK");
}

void on_availability(vsomeip::service_t, vsomeip::instance_t, bool available) {
    g_available = available;
    logf("AudioManager CommandControl %s", available ? "available" : "not available");
}

void socket_loop(int fd) {
    pollfd fds[3] = {{fd, POLLIN, 0}, {g_stop_pipe[0], POLLIN, 0}, {g_opt.control_stdin ? 0 : -1, POLLIN, 0}};
    std::string cmd;
    for (;;) {
        if (poll(fds, 3, -1) < 0) {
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
        }
        if (!(fds[0].revents & POLLIN)) continue;
        uint8_t d[16];
        ssize_t n = recv(fd, d, sizeof d, 0);
        if (n != roller_remap::kDatagramSize || d[0] != roller_remap::kMagic) {
            if (n >= 0) logf("ignored a datagram of %zd byte(s)", n);
            continue;
        }
        if (d[1] != roller_remap::kEventTurn) continue;  // the press is for the mute stage
        int clicks = roller_remap::roller_clicks(d[2]);
        if (clicks != 0) volume_step(clicks, g_accel.steps(clicks, now_ms()));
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
    int fd = open_socket();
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
    std::thread sock_thread(socket_loop, fd);
    logf("listening on %s, sink %u", g_opt.socket_path.c_str(), g_opt.sink);

    g_app->start();  // returns after stop(), or if vsomeip gives up on its own

    pthread_kill(sig_thread.native_handle(), SIGTERM);  // wakes the sigwait if no signal came
    sock_thread.join();
    sig_thread.join();
    close(fd);
    unlink(g_opt.socket_path.c_str());
    logf("stopped");
    return 0;
}
