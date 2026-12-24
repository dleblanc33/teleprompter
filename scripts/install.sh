#!/bin/bash
# Installs the newest Teleprompter from GitHub into Applications, without macOS blocking it.
# Files downloaded by curl are not marked "downloaded from the internet", so Gatekeeper does not stop the app.
#   curl -fsSL https://raw.githubusercontent.com/dleblanc33/teleprompter/main/scripts/install.sh | bash
# For testing: DMG_URL (any curl URL, e.g. file://...), DEST_DIR (default /Applications), NO_OPEN=1.
set -euo pipefail
URL="${DMG_URL:-https://github.com/dleblanc33/teleprompter/releases/latest/download/Teleprompter.dmg}"
DEST="${DEST_DIR:-/Applications}"
NAME="Teleprompter.app"
OLD_NAME="ScreenCue Prompter.app" # what this app was called before 1.24.0

[ "$(uname -s)" = "Darwin" ] || { echo "This installer is for macOS."; exit 1; }
[ "$(uname -m)" = "arm64" ] || { echo "Teleprompter needs a Mac with Apple Silicon (M1 or newer)."; exit 1; }
[ -w "$DEST" ] || { echo "Cannot write to $DEST. Run this from an administrator account."; exit 1; }

WORK="$(mktemp -d)"
MOUNT="$WORK/mnt"
cleanup() { hdiutil detach "$MOUNT" -quiet -force >/dev/null 2>&1 || true; rm -rf "$WORK"; }
trap cleanup EXIT

echo "Downloading Teleprompter..."
curl -fL --progress-bar -o "$WORK/app.dmg" "$URL"
mkdir -p "$MOUNT"
hdiutil attach "$WORK/app.dmg" -nobrowse -readonly -noautoopen -mountpoint "$MOUNT" >/dev/null
[ -d "$MOUNT/$NAME" ] || { echo "The download did not contain $NAME."; exit 1; }
codesign --verify --deep --strict "$MOUNT/$NAME" || { echo "The downloaded app failed its signature check, so it was not installed."; exit 1; }

# quit a running copy first, then replace it
for n in "$NAME" "$OLD_NAME"; do
  if pgrep -f "$DEST/$n/Contents/MacOS/applet" >/dev/null 2>&1; then
    osascript -e "tell application \"$DEST/$n\" to quit" >/dev/null 2>&1 || true
    sleep 2
  fi
done
rm -rf "${DEST:?}/$NAME"
ditto "$MOUNT/$NAME" "$DEST/$NAME"
rm -rf "${DEST:?}/$OLD_NAME" # saved scripts live elsewhere and are kept
echo "Installed $DEST/$NAME"
[ "${NO_OPEN:-0}" = "1" ] || open "$DEST/$NAME"
