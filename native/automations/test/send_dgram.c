// SPDX-License-Identifier: GPL-3.0-or-later
/* send_dgram PATH HEXBYTE... [, HEXBYTE...]...: sends one datagram per group (groups split by a lone ","), as the
 * HMI hook would, all at once (a fast spin's back-to-back notifications). Exit 1 if a send fails. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>

static int send_one(int fd, const struct sockaddr_un *a, const unsigned char *d, int n) {
    if (sendto(fd, d, n, 0, (const struct sockaddr *)a, sizeof *a) != n) {
        perror("sendto");
        return 1;
    }
    return 0;
}

int main(int argc, char **argv) {
    unsigned char d[64];
    int n = 0;
    struct sockaddr_un a;
    if (argc < 2) return 2;
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    strncpy(a.sun_path, argv[1], sizeof a.sun_path - 1);
    int fd = socket(AF_UNIX, SOCK_DGRAM, 0);
    for (int i = 2; i < argc; ++i) {
        if (strcmp(argv[i], ",") == 0) {
            if (send_one(fd, &a, d, n)) return 1;
            n = 0;
        } else if (n < (int)sizeof d) {
            d[n++] = (unsigned char)strtoul(argv[i], NULL, 16);
        }
    }
    return send_one(fd, &a, d, n);
}
