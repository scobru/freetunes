#!/usr/bin/env bash
# Rebuilds ui/public/walzer/editor: Walzer's own editor at a pinned commit, plus walzer-editor.patch (inline workers for
# Freenet's opaque origin, the messages it exchanges with the Create page, and the parts the page already has hidden).
set -euo pipefail
COMMIT=45fb9de
root=$(cd "$(dirname "$0")/.." && pwd)
out=$root/ui/public/walzer/editor
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git clone -q https://github.com/DominikScholz/walzer "$work"
cd "$work"
git checkout -q "$COMMIT"
git apply "$root/scripts/walzer-editor.patch"
rm examples/*.music.js
npm ci --ignore-scripts
WALZER_BASE=./ VITE_WALZER_AUDIO=../audio/ npx vite build
rm -rf "$out"
mkdir -p "$out"
cp -r dist/index.html dist/assets dist/engine dist/favicon.* "$out"
mkdir "$out/brand"
cp public/brand/walzer.svg "$out/brand"
cp public/THIRD_PARTY_NOTICES.txt "$out"
