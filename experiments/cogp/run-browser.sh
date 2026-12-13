#!/usr/bin/env bash
# The COGP browser benchmark, one case per process (fresh dev server and browser each):
#   nix develop -c experiments/cogp/run-browser.sh
set -euo pipefail
cd "$(dirname "$0")/../../apps/demo"
for c in 10000:12 10000:14 50000:12 50000:14; do
  timeout 300 node scripts/browser-bench-cogp.ts --cases=$c --out=browser-${c/:/-z}.json
done
