#!/bin/bash
# Downloads the official Node binary for Apple Silicon, verifies its checksum, and copies it to $1.
# Usage: bash scripts/fetch-node.sh <destination-file>
set -euo pipefail
NODE_VERSION="${NODE_VERSION:-v24.19.0}"
ARCH=darwin-arm64
BASE="https://nodejs.org/dist/$NODE_VERSION"
DEST="$1"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
echo "Downloading Node $NODE_VERSION ($ARCH)..."
curl -fsSL "$BASE/node-$NODE_VERSION-$ARCH.tar.gz" -o "$WORK/node.tgz"
curl -fsSL "$BASE/SHASUMS256.txt" -o "$WORK/SHASUMS256.txt"
EXPECTED=$(grep " node-$NODE_VERSION-$ARCH.tar.gz\$" "$WORK/SHASUMS256.txt" | cut -d' ' -f1)
ACTUAL=$(shasum -a 256 "$WORK/node.tgz" | cut -d' ' -f1)
[ -n "$EXPECTED" ] && [ "$EXPECTED" = "$ACTUAL" ] || { echo "Checksum mismatch, aborting."; exit 1; }
echo "Checksum OK."
tar -xzf "$WORK/node.tgz" -C "$WORK" "node-$NODE_VERSION-$ARCH/bin/node"
mkdir -p "$(dirname "$DEST")"
cp "$WORK/node-$NODE_VERSION-$ARCH/bin/node" "$DEST"
