#!/bin/bash
# Builds dist/ScreenCue-Prompter-<version>-mac-arm64.dmg: a disk image with a self-contained ScreenCue Prompter.app
# (server, bundled Node and dependencies are inside the app) and an "Applications" shortcut to drag it to.
# Usage: bash scripts/package-dmg.sh      (Apple Silicon Macs; needs Node/npm and Swift on this Mac)
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION=$(node -p "require('./package.json').version")
DMG="dist/ScreenCue-Prompter-$VERSION-mac-arm64.dmg"
VOL="ScreenCue Prompter"
WORK="$(mktemp -d)"
MOUNT=""
cleanup() { [ -n "$MOUNT" ] && hdiutil detach "$MOUNT" -quiet -force 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT

# Finder finds the new disk image by its name, so an installer that is already open on this Mac (same name) would
# get the layout instead, and the new one would be left without it.
if [ -e "/Volumes/$VOL" ]; then
  echo "A \"$VOL\" disk image is already open. Eject it in Finder, then run this again."
  exit 1
fi

SRC="$WORK/src"
APP="$SRC/ScreenCue Prompter.app"
mkdir -p "$SRC/.background"
bash scripts/build-app.sh "$APP" >/dev/null

# Everything the server needs lives inside the app, so it can be dragged anywhere.
PAYLOAD="$APP/Contents/Resources/teleprompter"
mkdir -p "$PAYLOAD/runtime" "$PAYLOAD/scripts"
bash scripts/fetch-node.sh "$PAYLOAD/runtime/node"
cp -R server shared public package.json package-lock.json "$PAYLOAD/"
cp scripts/app-start.sh scripts/app-stop.sh "$PAYLOAD/scripts/"
bash scripts/build-helper.sh "$PAYLOAD/helper" >/dev/null
[ -x "$PAYLOAD/helper/ScreenCue Solo Mode.app/Contents/MacOS/ScreenCue Solo Mode" ] || { echo "The Solo Mode window was not built (is Swift installed?)"; exit 1; }
(cd "$PAYLOAD" && npm ci --omit=dev --silent)
COMMIT=$(git describe --always --dirty 2>/dev/null || echo "")
printf '{"commit":"%s","built":"%s"}\n' "$COMMIT" "$(date +%Y-%m-%d)" > "$PAYLOAD/build.json"
# sign again now that the app contains the server (ad hoc: no Apple Developer ID)
codesign -s - --force --deep "$APP"
codesign --verify --deep --strict "$APP"

swift scripts/make-dmg-background.swift "$SRC/.background/background.png"
ln -s /Applications "$SRC/Applications"
cp scripts/dmg-help.html "$SRC/macOS blocked it.html"

mkdir -p dist
RW="$WORK/rw.dmg"
hdiutil create -srcfolder "$SRC" -volname "$VOL" -fs HFS+ -format UDRW -ov "$RW" -quiet
MOUNT=$(hdiutil attach "$RW" -readwrite -noverify -noautoopen | awk -F'\t' '/\/Volumes\//{print $NF}' | tail -1)
echo "Mounted at $MOUNT"

# Window size, icon positions and the background picture (this asks Finder, which is only needed here).
if ! osascript <<OSA
tell application "Finder"
  tell disk "$VOL"
    open
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set pathbar visible of container window to false
    set sidebar width of container window to 0
    set bounds of container window to {160, 80, 920, 710} -- 760 wide; 630 tall = 600 of content plus the title bar and a little spare
    set opts to the icon view options of container window
    set arrangement of opts to not arranged
    set icon size of opts to 128
    set text size of opts to 13
    set background picture of opts to file ".background:background.png"
    set position of item "ScreenCue Prompter.app" of container window to {190, 185}
    set position of item "Applications" of container window to {570, 185}
    set position of item "macOS blocked it.html" of container window to {190, 360}
    update without registering applications
    delay 1
    close
  end tell
end tell
OSA
then
  echo "Could not lay out the window with Finder (allow it when macOS asks, then run again)."
  exit 1
fi
sync
sleep 2
hdiutil detach "$MOUNT" -quiet
MOUNT=""
rm -f "$DMG"
hdiutil convert "$RW" -format UDZO -imagekey zlib-level=9 -o "$DMG" -quiet
# a copy with a fixed name, so ".../releases/latest/download/ScreenCue-Prompter.dmg" always points at the newest
cp "$DMG" "dist/ScreenCue-Prompter.dmg"
ls -lh "$DMG" "dist/ScreenCue-Prompter.dmg"
