#!/bin/bash
# Container entrypoint: main screen (:99) with an XFCE session, then wait.
set -u
mkdir -p /root/teammates/profiles /root/teammates/files /root/.vnc
x11vnc -storepasswd "${VNC_PASSWORD:-teammate}" /root/.vnc/passwd >/dev/null 2>&1
rm -f /tmp/.X11-unix/X* /tmp/.X*-lock
/usr/local/bin/teammates-screen start 99 >/dev/null
DISPLAY=:99 setsid dbus-launch --exit-with-session xfce4-session >/tmp/xfce.log 2>&1 < /dev/null &
touch /tmp/teammates-ready
exec sleep infinity
