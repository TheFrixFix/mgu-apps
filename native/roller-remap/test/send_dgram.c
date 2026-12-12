// SPDX-License-Identifier: GPL-3.0-or-later
/* send_dgram PATH HEXBYTE...: sends one datagram, as the HMI hook would. Exit 1 if the send fails. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>

int main(int argc, char **argv) {
    unsigned char d[64];
    int n = 0;
    struct sockaddr_un a;
    if (argc < 2) return 2;
    for (int i = 2; i < argc && n < (int)sizeof d; ++i) d[n++] = (unsigned char)strtoul(argv[i], NULL, 16);
    memset(&a, 0, sizeof a);
    a.sun_family = AF_UNIX;
    strncpy(a.sun_path, argv[1], sizeof a.sun_path - 1);
    int fd = socket(AF_UNIX, SOCK_DGRAM, 0);
    if (sendto(fd, d, n, 0, (struct sockaddr *)&a, sizeof a) != n) {
        perror("sendto");
        return 1;
    }
    return 0;
}
