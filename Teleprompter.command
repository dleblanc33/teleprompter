#!/bin/bash
# Double-click to start the teleprompter server and open the controller in Chrome.
# Close this window (or press Ctrl-C) to stop the server.
cd "$(dirname "$0")" || exit 1

open_controller() {
  # 127.0.0.1, not "localhost": another program may own the IPv6 side of localhost.
  open -a "Google Chrome" "http://127.0.0.1:$1/control" 2>/dev/null || open "http://127.0.0.1:$1/control"
}
# A port counts as busy if anything answers on IPv4 or IPv6.
in_use() {
  (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && return 0
  curl -gs --max-time 1 -o /dev/null "http://[::1]:$1/" 2>/dev/null && return 0
  return 1
}

# Find a port: reuse our own server if it is already running, else the first free port from 3000.
PORT=""
for p in $(seq "${START_PORT:-3000}" $((${START_PORT:-3000} + 30))); do
  if in_use "$p"; then
    if [ "$(curl -fs --max-time 1 "http://127.0.0.1:$p/health" 2>/dev/null)" = "teleprompter ok" ]; then
      open_controller "$p"   # our server is already running here
      exit 0
    fi
  else
    PORT=$p
    break
  fi
done
if [ -z "$PORT" ]; then echo "No free port found between 3000 and 3030."; read -r -p "Press Return to close."; exit 1; fi

# Prefer the Node bundled with the shared package (runtime/node); else use the system one.
if [ -x ./runtime/node ]; then
  NODE=./runtime/node
elif command -v node >/dev/null 2>&1; then
  NODE=node
  [ -d node_modules ] || npm install --silent
else
  echo "Node.js is not installed. Install it from https://nodejs.org, then run this again."
  read -r -p "Press Return to close."
  exit 1
fi

caffeinate -i -w $$ &   # keep the Mac awake while this window is open

# Open Chrome once the server answers (first start only).
(
  for _ in $(seq 1 50); do
    [ "$(curl -fs --max-time 1 "http://127.0.0.1:$PORT/health" 2>/dev/null)" = "teleprompter ok" ] && break
    sleep 0.1
  done
  open_controller "$PORT"
) &

# Exit code 75 means "restart me" (the in-app update button asks for it).
NODE_PID=""
trap 'kill $NODE_PID 2>/dev/null; exit 0' INT TERM HUP
while true; do
  TP_SUPERVISED=1 PORT=$PORT HTTPS_PORT=$((PORT + 443)) "$NODE" server/index.js &
  NODE_PID=$!
  wait $NODE_PID
  [ $? -eq 75 ] || break
  echo "Restarting after update..."
done
