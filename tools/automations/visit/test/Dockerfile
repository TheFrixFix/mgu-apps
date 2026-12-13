# The hand install's bench: the car's Node (8.16.2) and the car's BusyBox (1.27.2), as on the head unit.
FROM busybox:1.27.2 AS bb
FROM node:8.16.2-slim
COPY --from=bb /bin/busybox /bin/busybox
