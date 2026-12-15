#!/bin/bash
# Used by ScreenCue Prompter.app when it quits: stop the server it started.
PIDFILE="${TMPDIR:-/tmp}/teleprompter-app.pid"
[ -f "$PIDFILE" ] || exit 0
PID=$(cat "$PIDFILE")
pkill -P "$PID" 2>/dev/null   # the node server
kill "$PID" 2>/dev/null       # its supervisor loop
rm -f "$PIDFILE"
