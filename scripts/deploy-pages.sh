#!/usr/bin/env bash
# Build the demo for GitHub Pages and publish it on the gh-pages branch.
#
#   nix develop -c scripts/deploy-pages.sh
#
# The site is served under /<repo>/, so the build gets that base path
# (STAGEMAP_BASE). Options that need the dev server's middleware are hidden in
# static builds. gh-pages holds only the latest build, so it is force-pushed.
set -euo pipefail

root=$(git rev-parse --show-toplevel)
base=${STAGEMAP_BASE:-/effect-cartography/}
remote=$(git -C "$root" remote get-url origin)
rev=$(git -C "$root" rev-parse --short HEAD)

(cd "$root/apps/demo" && STAGEMAP_BASE="$base" pnpm exec vite build)

out=$(mktemp -d)
cp -r "$root/apps/demo/dist/." "$out/"
touch "$out/.nojekyll" # serve files as-is (no Jekyll processing)

cd "$out"
git init -q -b gh-pages
git add -A
git -c user.name="$(git -C "$root" config user.name)" -c user.email="$(git -C "$root" config user.email)" \
  commit -qm "Deploy demo from $rev"
git push -q -f "$remote" gh-pages
echo "published $rev to gh-pages ($out)"
