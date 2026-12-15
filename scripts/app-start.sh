#!/bin/bash
# Used by ScreenCue Prompter.app. Starts the server in the background (or reuses one that is already
# running) and prints "<port> started" or "<port> reused". On failure prints "ERROR <message>".
cd "$(dirname "$0")/.." || { echo "ERROR cannot find the project folder"; exit 1; }
PIDFILE="${TMPDIR:-/tmp}/teleprompter-app.pid"
LOG="$HOME/Library/Logs/Teleprompter.log"
mkdir -p "$(dirname "$LOG")"

in_use() {
  (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && return 0
  curl -gs --max-time 1 -o /dev/null "http://[::1]:$1/" 2>/dev/null && return 0
  return 1
}
is_ours() { [ "$(curl -fs --max-time 1 "http://127.0.0.1:$1/health" 2>/dev/null)" = "teleprompter ok" ]; }

PORT=""
for p in $(seq "${START_PORT:-3000}" $((${START_PORT:-3000} + 30))); do
  if in_use "$p"; then
    if is_ours "$p"; then echo "$p reused"; exit 0; fi
  else
    PORT=$p; break
  fi
done
[ -n "$PORT" ] || { echo "ERROR no free port between 3000 and 3030"; exit 1; }

# A Dock app has a minimal PATH, so look for Node in the usual places.
NODE=""
for c in ./runtime/node /opt/homebrew/bin/node /usr/local/bin/node "$(command -v node 2>/dev/null)"; do
  [ -n "$c" ] && [ -x "$c" ] && NODE="$c" && break
done
if [ -z "$NODE" ] && [ -d "$HOME/.nvm/versions/node" ]; then
  NODE="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | tail -1)"
fi
[ -n "$NODE" ] || { echo "ERROR Node.js was not found. Install it from https://nodejs.org"; exit 1; }
[ -d node_modules ] || { echo "ERROR dependencies are missing. Run npm install in the project folder"; exit 1; }

# Supervisor loop: exit code 75 means "restart me" (the in-app update button asks for it).
NODE_DIR="$(cd "$(dirname "$NODE")" && pwd)"
nohup bash -c '
  export PATH="$2:/opt/homebrew/bin:/usr/local/bin:$PATH"
  while true; do
    TP_SUPERVISED=1 PORT="$0" HTTPS_PORT=$(($0 + 443)) "$1" server/index.js
    [ $? -eq 75 ] || break
  done
' "$PORT" "$NODE" "$NODE_DIR" >>"$LOG" 2>&1 &
echo $! > "$PIDFILE"
caffeinate -i -w $! >/dev/null 2>&1 &   # keep the Mac awake while the server runs

for _ in $(seq 1 60); do
  is_ours "$PORT" && { echo "$PORT started"; exit 0; }
  sleep 0.1
done
echo "ERROR the server did not start. See ~/Library/Logs/Teleprompter.log"
exit 1
