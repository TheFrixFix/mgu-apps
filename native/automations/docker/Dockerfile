# SPDX-License-Identifier: GPL-3.0-or-later
# roller-remap build and test image: the head unit's toolchain and runtime.
# Ubuntu 18.04 amd64 = gcc 7.5, glibc 2.27, libstdc++ 6.0.24, as mgu-inputgate.so and the car's vsomeip were built.
# The tests run the car's own libvsomeip3/libvsomeip2 (mounted at /car-libs), which need boost_system and boost_filesystem 1.65,
# libdlt (a no-op stub, built by the Makefile: 18.04 has none) and libsystemd.
FROM --platform=linux/amd64 ubuntu:18.04
RUN for i in 1 2 3 4 5; do \
      apt-get update -q \
      && DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends \
           g++ make binutils libboost-system1.65.1 libboost-filesystem1.65.1 libsystemd0 \
      && break; \
      [ "$i" = 5 ] && exit 1; sleep 20; \
    done \
 && rm -rf /var/lib/apt/lists/*
# The car's libraries NEED libboost_system.so.1.65.0 and (the dlopened cfg plugin) libboost_filesystem.so.1.65.0 (Ubuntu's is .1.65.1, the same ABI), and the unit's loader
# is /lib/ld-linux-x86-64.so.2 (no /lib64): binaries for the unit are linked with that interpreter.
RUN ln -s /usr/lib/x86_64-linux-gnu/libboost_system.so.1.65.1 /usr/lib/x86_64-linux-gnu/libboost_system.so.1.65.0 \
 && ln -s /usr/lib/x86_64-linux-gnu/libboost_filesystem.so.1.65.1 /usr/lib/x86_64-linux-gnu/libboost_filesystem.so.1.65.0 \
 && ln -s /lib/x86_64-linux-gnu/ld-2.27.so /lib/ld-linux-x86-64.so.2
