#!/bin/bash
# Builds ScreenCue Prompter.app (macOS) in the project folder. Run: bash scripts/build-app.sh
# The app must stay in the project folder (it finds the server next to itself); drag it to the Dock.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-ScreenCue Prompter.app}"
rm -rf "$OUT"
osacompile -s -o "$OUT" scripts/Teleprompter.applescript

# icon: build an .icns from the 1024px app icon (replace public/icons/app-icon-1024.png to use your own)
ICONSET="$(mktemp -d)/AppIcon.iconset"
mkdir -p "$ICONSET"
SRC=public/icons/app-icon-1024.png
for s in 16 32 128 256 512; do
  sips -z $s $s "$SRC" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s*2)) $((s*2)) "$SRC" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$OUT/Contents/Resources/applet.icns"

PLIST="$OUT/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleName ScreenCue Prompter" "$PLIST" 2>/dev/null || /usr/libexec/PlistBuddy -c "Add :CFBundleName string ScreenCue Prompter" "$PLIST"
/usr/libexec/PlistBuddy -c "Add :CFBundleDisplayName string ScreenCue Prompter" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier local.screencue.prompter" "$PLIST" 2>/dev/null || /usr/libexec/PlistBuddy -c "Add :CFBundleIdentifier string local.screencue.prompter" "$PLIST"
# osacompile also ships a generic script icon in Assets.car and points CFBundleIconName at it, which
# macOS prefers over applet.icns. Remove both so our icon is used.
/usr/libexec/PlistBuddy -c "Add :LSMultipleInstancesProhibited bool true" "$PLIST" 2>/dev/null || true
/usr/libexec/PlistBuddy -c "Delete :CFBundleIconName" "$PLIST" 2>/dev/null || true
rm -f "$OUT/Contents/Resources/Assets.car"
touch "$OUT"
codesign -s - --force --deep "$OUT" >/dev/null 2>&1 || true
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$OUT" >/dev/null 2>&1 || true
echo "Built $OUT"
# The Mac prompter's native window lives next to the server (the packaging scripts build their own copy).
if [ $# -eq 0 ]; then
  bash scripts/build-helper.sh || echo "The Mac prompter window was not built; the controller will use Chrome's floating window instead."
fi
