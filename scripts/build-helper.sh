#!/bin/bash
# Builds the Solo Mode's native window ("Teleprompter Solo Mode.app") from native/MacPrompter.swift.
# Usage: bash scripts/build-helper.sh [folder]     (default folder: helper, next to the server)
# Needs the Swift compiler (Xcode or the Command Line Tools). Without it nothing is built and the controller
# falls back to Chrome's floating window.
set -euo pipefail
cd "$(dirname "$0")/.."
DEST="${1:-helper}"
NAME="Teleprompter Solo Mode"
APP="$DEST/$NAME.app"
if ! xcrun -f swiftc >/dev/null 2>&1; then
  echo "Swift compiler not found: skipped building $NAME (the controller will use Chrome's floating window)."
  exit 0
fi
VERSION=$(node -p "require('./package.json').version" 2>/dev/null || echo "1.0.0")
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/$NAME.app/Contents/MacOS"
swiftc -O -target arm64-apple-macos13.0 -o "$TMP/$NAME.app/Contents/MacOS/$NAME" native/MacPrompter.swift
cat > "$TMP/$NAME.app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$NAME</string>
  <key>CFBundleDisplayName</key><string>$NAME</string>
  <key>CFBundleIdentifier</key><string>com.lxblanc.teleprompter.solo</string>
  <key>CFBundleExecutable</key><string>$NAME</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key>
  <dict><key>NSAllowsLocalNetworking</key><true/></dict>
</dict>
</plist>
PLIST
codesign -s - --force "$TMP/$NAME.app" >/dev/null 2>&1 || true
mkdir -p "$DEST"
rm -rf "$APP" "$DEST/ScreenCue Mac Prompter.app" "$DEST/ScreenCue Solo Mode.app" # (the last two are earlier names)
mv "$TMP/$NAME.app" "$APP"
echo "Built $APP"
