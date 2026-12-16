#!/bin/bash
# Builds dist/ScreenCue-Prompter-<version>-mac-arm64.zip: a self-contained package (bundled Node) that
# runs on Apple Silicon Macs with no installs. Usage: bash scripts/package-mac.sh
set -euo pipefail
cd "$(dirname "$0")/.."
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

STAGE="$WORK/ScreenCue Prompter"
mkdir -p "$STAGE/runtime"
bash scripts/fetch-node.sh "$STAGE/runtime/node"

cp -R server shared public package.json package-lock.json Teleprompter.command Enable-Updates.command "$STAGE/"
cp README.md "$STAGE/README.md"
mkdir -p "$STAGE/scripts"
cp scripts/app-start.sh scripts/app-stop.sh "$STAGE/scripts/"
bash scripts/build-app.sh "$STAGE/ScreenCue Prompter.app" >/dev/null
bash scripts/build-helper.sh "$STAGE/helper" >/dev/null
[ -x "$STAGE/helper/ScreenCue Mac Prompter.app/Contents/MacOS/ScreenCue Mac Prompter" ] || { echo "The Mac prompter window was not built (is Swift installed?)"; exit 1; }
(cd "$STAGE" && npm ci --omit=dev --silent)
VERSION=$(node -p "require('./package.json').version")
COMMIT=$(git describe --always --dirty 2>/dev/null || echo "")
printf '{"commit":"%s","built":"%s"}\n' "$COMMIT" "$(date +%Y-%m-%d)" > "$STAGE/build.json"
ZIP="dist/ScreenCue-Prompter-$VERSION-mac-arm64.zip"
cat > "$STAGE/READ ME FIRST.txt" <<'TXT'
ScreenCue Prompter (Apple Silicon Macs)

1. Unzip this folder anywhere (Desktop or Documents is fine).
2. Double-click "Teleprompter.command". If macOS blocks it, open System Settings > Privacy & Security, scroll to
   Security and click "Open Anyway" (only needed the first time).
3. Chrome opens the controller. Scan the QR code with the iPad camera.

Or use "ScreenCue Prompter.app" in this folder instead (same "Open Anyway" step the first time): it starts the server and
opens the controller in its own Chrome window. Drag it to the Dock. Keep it in this folder.

To get updates from GitHub (instead of receiving a new zip): double-click "Enable-Updates.command" once
(same "Open Anyway" step the first time). You need access to the repository. After that, use the
"Check for updates" button in the controller.

Needs Google Chrome. Close the Terminal window to stop. Full instructions: README.md
If macOS says it can't be opened, run once in Terminal:  xattr -dr com.apple.quarantine <this folder>
TXT

mkdir -p dist
rm -f "$ZIP"
(cd "$WORK" && zip -qry "$OLDPWD/$ZIP" "ScreenCue Prompter")
ls -lh "$ZIP"
