#!/usr/bin/env bash
# Publish the contents of web/ to the gh-pages branch.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REMOTE="${REMOTE:-origin}"
BRANCH="$(git -C "$HERE" rev-parse --short HEAD)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

cp -a "$HERE/web/." "$TMP/"
touch "$TMP/.nojekyll"

git -C "$TMP" init -q -b gh-pages
git -C "$TMP" add -A
git -C "$TMP" \
  -c user.name="$(git -C "$HERE" config user.name)" \
  -c user.email="$(git -C "$HERE" config user.email)" \
  commit -q -m "deploy: web synth $BRANCH"
git -C "$TMP" remote add origin "$(git -C "$HERE" remote get-url "$REMOTE")"
git -C "$TMP" push -q -f origin gh-pages

echo "deployed web/ to gh-pages (source $BRANCH)"
