# SPDX-License-Identifier: GPL-3.0-or-later
# roller-remap: the HMI hook and the volume helper, and easy exit's car helper (our own SOME/IP transport), built
# with the head unit's toolchain (docker/Dockerfile).
#
#   ./build.sh [target]     on the Mac: runs make in the build container (image built when missing)
#   make                    in the container: build/libroller-remap-hook.so, build/roller-remap-helper,
#                           build/easy-exit-helper
#   make test               in the container: accel_test, guard_test, press_test, hook_test (plain, and with mgu-inputgate.so before and
#                           after it), helper_test, easy_exit_test
#
# CAR_LIBS: a folder with the car's libvsomeip3.so.3.1.34, libvsomeip3-cfg.so.3.1.34 (the configuration
# plugin vsomeip dlopens), libvsomeip3-sd.so.3.1.34, libvsomeip2.so (the vsomeip 2 shim, on the car
# libvsomeip.so.2.99.99), libCommonAPI-SomeIP.so.3.1.12 (all from p7 /usr/lib) and mgu-inputgate.so (from
# /var/opt/mgu-inputgate). Not in git.
CAR_LIBS ?= /car-libs
B        ?= build
L        = $(B)/link

CXX      = g++
CC       = gcc
CXXFLAGS = -std=c++14 -O2 -g -Wall -Wextra -Werror
V2       = -Isrc -isystem third_party/vsomeip/interface/compat
V3       = -Isrc -isystem third_party/vsomeip/interface
UNIT_LD  = -Wl,--dynamic-linker=/lib/ld-linux-x86-64.so.2
SYMBOL   = _ZN9CommonAPI6SomeIP10Connection18handleProxyReceiveERKSt10shared_ptrIN7vsomeip7messageEE

.PHONY: all test test-easy-exit check-symbol clean
all: $(B)/libroller-remap-hook.so $(B)/roller-remap-helper $(B)/easy-exit-helper

# The hook: only libdl, libpthread, libstdc++ and libc; vsomeip objects are used through their vtables.
$(B)/libroller-remap-hook.so: src/hook.cpp src/protocol.h src/hook.map | $(B)
	$(CXX) $(CXXFLAGS) $(V2) -fPIC -fvisibility=hidden -shared -Wl,-z,defs -Wl,--version-script=src/hook.map \
	  -o $@ src/hook.cpp -ldl -lpthread

$(B)/roller-remap-helper: src/helper.cpp src/protocol.h src/accel.h src/guard.h src/press.h | $(L)/.done
	$(CXX) $(CXXFLAGS) $(V3) $(UNIT_LD) -o $@ src/helper.cpp -L$(L) -lvsomeip3 -lpthread -Wl,-rpath-link,$(L)

$(B)/easy-exit-helper: src/easy_exit_helper.cpp | $(L)/.done
	$(CXX) $(CXXFLAGS) $(V3) $(UNIT_LD) -o $@ src/easy_exit_helper.cpp -L$(L) -lvsomeip3 -lpthread -Wl,-rpath-link,$(L)

# The car's libraries under their sonames, and a no-op libdlt.so.2 (the five DLT functions vsomeip imports;
# Ubuntu 18.04 has no libdlt).
$(L)/.done: test/dlt_stub.c | $(B)
	mkdir -p $(L)
	ln -sf $(abspath $(CAR_LIBS))/libvsomeip3.so.3.1.34 $(L)/libvsomeip3.so.3
	ln -sf libvsomeip3.so.3 $(L)/libvsomeip3.so
	ln -sf $(abspath $(CAR_LIBS))/libvsomeip2.so $(L)/libvsomeip.so.2
	ln -sf libvsomeip.so.2 $(L)/libvsomeip.so
	ln -sf $(abspath $(CAR_LIBS))/libvsomeip3-cfg.so.3.1.34 $(L)/libvsomeip3-cfg.so.3
	ln -sf $(abspath $(CAR_LIBS))/libvsomeip3-sd.so.3.1.34 $(L)/libvsomeip3-sd.so.3
	$(CC) -shared -fPIC -Wl,-soname,libdlt.so.2 -o $(L)/libdlt.so.2 test/dlt_stub.c
	touch $@

$(B)/libfake-capi.so: test/fake_capi.cpp | $(L)/.done
	$(CXX) $(CXXFLAGS) $(V2) -fPIC -fvisibility=hidden -shared -o $@ $< -L$(L) -lvsomeip

$(B)/hook_test: test/hook_test.cpp src/protocol.h $(B)/libfake-capi.so
	$(CXX) $(CXXFLAGS) $(V2) -o $@ $< -L$(B) -lfake-capi -L$(L) -lvsomeip -Wl,-rpath-link,$(L)

$(B)/fake_audiomanager: test/fake_audiomanager.cpp | $(L)/.done
	$(CXX) $(CXXFLAGS) $(V3) -o $@ $< -L$(L) -lvsomeip3 -lpthread -Wl,-rpath-link,$(L)

$(B)/fake_car: test/fake_car.cpp | $(L)/.done
	$(CXX) $(CXXFLAGS) $(V3) -o $@ $< -L$(L) -lvsomeip3 -lpthread -Wl,-rpath-link,$(L)

$(B)/accel_test: test/accel_test.cpp src/accel.h | $(B)
	$(CXX) $(CXXFLAGS) -Isrc -o $@ $<

$(B)/guard_test: test/guard_test.cpp src/guard.h | $(B)
	$(CXX) $(CXXFLAGS) -Isrc -o $@ $<

$(B)/press_test: test/press_test.cpp src/press.h | $(B)
	$(CXX) $(CXXFLAGS) -Isrc -o $@ $<

$(B)/send_dgram: test/send_dgram.c | $(B)
	$(CC) -O2 -Wall -o $@ $<

# The hook overrides the very symbol the car's CommonAPI-SomeIP exports, and exports nothing else.
check-symbol: $(B)/libroller-remap-hook.so
	readelf --dyn-syms -W $(CAR_LIBS)/libCommonAPI-SomeIP.so.3.1.12 | awk '$$7 != "UND" {print $$8}' | grep -x -q '$(SYMBOL)'
	readelf --dyn-syms -W $(B)/libroller-remap-hook.so | awk '$$4 == "FUNC" && $$7 != "UND" {print $$8}' | grep -x -q '$(SYMBOL)'
	@echo "ok   hook exports the car's handleProxyReceive symbol"
	@n=$$(readelf --dyn-syms -W $(B)/libroller-remap-hook.so | awk '$$1 ~ /^[0-9]+:$$$$/ && $$4 != "NOTYPE" && $$5 != "LOCAL" && $$7 != "UND" && $$8 != "_init" && $$8 != "_fini"' | grep -c .); \
	  if [ $$n -eq 1 ]; then echo "ok   ...and nothing else (weak template code stays local)"; else echo "FAIL hook exports $$n symbols"; exit 1; fi

HOOK = $(abspath $(B)/libroller-remap-hook.so)
IG   = $(abspath $(CAR_LIBS))/mgu-inputgate.so
RUN_HOOK = LD_LIBRARY_PATH=$(B):$(L) ROLLER_REMAP_SOCKET=/tmp/rr-hook-test.sock
test: all check-symbol $(B)/accel_test $(B)/guard_test $(B)/press_test $(B)/hook_test $(B)/fake_audiomanager $(B)/send_dgram $(B)/fake_car
	@echo "== accel_test"
	timeout -s KILL 30 $(B)/accel_test
	@echo "== guard_test"
	timeout -s KILL 30 $(B)/guard_test
	@echo "== press_test"
	timeout -s KILL 30 $(B)/press_test
	@echo "== hook_test"
	timeout -s KILL 30 env $(RUN_HOOK) LD_PRELOAD=$(HOOK) $(B)/hook_test
	@echo "== hook_test, preloaded before mgu-inputgate.so"
	timeout -s KILL 30 env $(RUN_HOOK) LD_PRELOAD="$(HOOK) $(IG)" $(B)/hook_test
	@echo "== hook_test, preloaded after mgu-inputgate.so"
	timeout -s KILL 30 env $(RUN_HOOK) LD_PRELOAD="$(IG) $(HOOK)" $(B)/hook_test
	@echo "== helper_test"
	timeout -s KILL 120 sh test/helper_test.sh $(B)
	@echo "== easy_exit_test"
	timeout -s KILL 180 sh test/easy_exit_test.sh $(B)

# Only easy exit's helper and its test (quicker while working on it)
test-easy-exit: $(B)/easy-exit-helper $(B)/fake_audiomanager $(B)/fake_car
	timeout -s KILL 180 sh test/easy_exit_test.sh $(B)

$(B):
	mkdir -p $@

clean:
	rm -rf build
