#!/bin/sh
# Copies the mod you run in Herdr into this repo, then shows what changed. Herdr's hot reload
# doesn't reliably follow a symlinked mod folder, so the live copy stays a real folder.
# mod.json is not copied: this repo's version docks the panel on the right for new installs.
set -e
live="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/github-prs"
here="$(cd "$(dirname "$0")" && pwd)/mods/github-prs"
for f in main.js diff.js pr.svg; do cp "$live/$f" "$here/$f"; done
git -C "$here" status --short
