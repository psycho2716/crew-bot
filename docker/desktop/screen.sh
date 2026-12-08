#!/bin/bash
# teammates-screen start|stop|list [N]
# Screen N is X display :N with a VNC server on port 5900 + (N - 99). :99 is the main screen.
set -u
cmd=${1:-list}
n=${2:-99}
port=$((5900 + n - 99))
res=${RESOLUTION:-1280x800x24}

case "$cmd" in
  start)
    if [ "$n" -lt 99 ] || [ "$n" -gt 102 ]; then echo "screen out of range" >&2; exit 2; fi
    if [ ! -S "/tmp/.X11-unix/X$n" ]; then
      rm -f "/tmp/.X$n-lock"
      setsid Xvfb ":$n" -screen 0 "$res" -nolisten tcp -ac >"/tmp/xvfb-$n.log" 2>&1 < /dev/null &
      for _ in $(seq 1 50); do [ -S "/tmp/.X11-unix/X$n" ] && break; sleep 0.1; done
    fi
    if ! pgrep -f "x11vnc -display :$n " >/dev/null; then
      x11vnc -display ":$n" -rfbport "$port" -rfbauth /root/.vnc/passwd -forever -shared -noxdamage -quiet -bg -o "/tmp/x11vnc-$n.log" >/dev/null 2>&1
    fi
    # Extra screens get a window manager; the main screen runs a full XFCE session (start.sh).
    if [ "$n" != 99 ] && ! pgrep -f "xfwm4 --display :$n" >/dev/null; then
      DISPLAY=":$n" setsid xfwm4 --display ":$n" --compositor=off >"/tmp/xfwm4-$n.log" 2>&1 < /dev/null &
    fi
    echo "screen-$n"
    ;;
  stop)
    [ "$n" = 99 ] && { echo "the main screen can't be stopped" >&2; exit 2; }
    pkill -f "x11vnc -display :$n " ; pkill -f "xfwm4 --display :$n" ; pkill -f "Xvfb :$n " ; pkill -f "display=:$n"
    rm -f "/tmp/.X11-unix/X$n" "/tmp/.X$n-lock"
    echo ok
    ;;
  list)
    for s in /tmp/.X11-unix/X*; do [ -S "$s" ] && echo "${s##*/X}"; done
    ;;
esac
