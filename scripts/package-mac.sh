#!/bin/bash
# Builds dist/Teleprompter-<version>-mac-arm64.zip: a self-contained package (bundled Node) that
# runs on Apple Silicon Macs with no installs. Usage: bash scripts/package-mac.sh
set -euo pipefail
cd "$(dirname "$0")/.."
NODE_VERSION="${NODE_VERSION:-v24.19.0}"
ARCH=darwin-arm64
BASE="https://nodejs.org/dist/$NODE_VERSION"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "Downloading Node $NODE_VERSION ($ARCH)..."
curl -fsSL "$BASE/node-$NODE_VERSION-$ARCH.tar.gz" -o "$WORK/node.tgz"
curl -fsSL "$BASE/SHASUMS256.txt" -o "$WORK/SHASUMS256.txt"
EXPECTED=$(grep " node-$NODE_VERSION-$ARCH.tar.gz\$" "$WORK/SHASUMS256.txt" | cut -d' ' -f1)
ACTUAL=$(shasum -a 256 "$WORK/node.tgz" | cut -d' ' -f1)
[ -n "$EXPECTED" ] && [ "$EXPECTED" = "$ACTUAL" ] || { echo "Checksum mismatch, aborting."; exit 1; }
echo "Checksum OK."

STAGE="$WORK/Teleprompter"
mkdir -p "$STAGE/runtime"
tar -xzf "$WORK/node.tgz" -C "$WORK" "node-$NODE_VERSION-$ARCH/bin/node"
cp "$WORK/node-$NODE_VERSION-$ARCH/bin/node" "$STAGE/runtime/node"

cp -R server shared public package.json package-lock.json Teleprompter.command Enable-Updates.command "$STAGE/"
cp README.md "$STAGE/README.md"
mkdir -p "$STAGE/scripts"
cp scripts/app-start.sh scripts/app-stop.sh "$STAGE/scripts/"
bash scripts/build-app.sh "$STAGE/Teleprompter.app" >/dev/null
(cd "$STAGE" && npm ci --omit=dev --silent)
VERSION=$(node -p "require('./package.json').version")
COMMIT=$(git describe --always --dirty 2>/dev/null || echo "")
printf '{"commit":"%s","built":"%s"}\n' "$COMMIT" "$(date +%Y-%m-%d)" > "$STAGE/build.json"
ZIP="dist/Teleprompter-$VERSION-mac-arm64.zip"
cat > "$STAGE/READ ME FIRST.txt" <<'TXT'
Teleprompter (Apple Silicon Macs)

1. Unzip this folder anywhere (Desktop or Documents is fine).
2. Right-click "Teleprompter.command" > Open > Open.  (Only needed the first time.)
3. Chrome opens the controller. Scan the QR code with the iPad camera.

Or use "Teleprompter.app" in this folder instead (right-click > Open the first time): it starts the server and
opens the controller in its own Chrome window. Drag it to the Dock. Keep it in this folder.

To get updates from GitHub (instead of receiving a new zip): double-click "Enable-Updates.command" once
(right-click > Open the first time). You need access to the private repository. After that, use the
"Check for updates" button in the controller.

Needs Google Chrome. Close the Terminal window to stop. Full instructions: README.md
If macOS says it can't be opened, run once in Terminal:  xattr -dr com.apple.quarantine <this folder>
TXT

mkdir -p dist
rm -f "$ZIP"
(cd "$WORK" && zip -qry "$OLDPWD/$ZIP" Teleprompter)
ls -lh "$ZIP"
