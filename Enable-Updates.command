#!/bin/bash
# Run this ONCE in a copy that came from a zip. It connects the folder to the GitHub repository,
# so the "Check for updates" button in the controller can pull new versions. Your script and
# settings (stored in Chrome) are not touched.
cd "$(dirname "$0")" || exit 1
REPO="${TP_REPO:-https://github.com/dleblanc33/teleprompter.git}"
pause() { read -r -p "Press Return to close."; }

if ! command -v git >/dev/null 2>&1; then
  echo "Git is not installed. A prompt to install the Command Line Tools should appear; install them, then run this again."
  xcode-select --install 2>/dev/null
  pause; exit 1
fi
if [ -d .git ]; then echo "This folder already uses git. Use the Check for updates button in the controller."; pause; exit 0; fi

# The repository is private: use the GitHub CLI login if available, otherwise Git will ask you to sign in.
if command -v gh >/dev/null 2>&1; then gh auth setup-git >/dev/null 2>&1; fi

git init -q -b main
git remote add origin "$REPO"
echo "Connecting to GitHub (sign in if asked)..."
if ! git fetch origin; then
  rm -rf .git
  echo; echo "Could not reach the repository. Make sure you have been invited to it and are signed in to GitHub, then run this again."
  pause; exit 1
fi

# Use main once it contains the updater; until then use the feature branch that does.
BRANCH=main
git cat-file -e origin/main:server/update.js 2>/dev/null || BRANCH=feature/version-stamp
git checkout -q -f -B "$BRANCH" "origin/$BRANCH"
echo; echo "Done. This copy now updates from GitHub ($BRANCH). Start it with Teleprompter.command and use Check for updates."
pause
