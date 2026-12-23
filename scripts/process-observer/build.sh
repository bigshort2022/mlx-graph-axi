#!/bin/sh
# Run from an isolated mlx-graph-axi checkout after npm run build. Never install the addon.
set -eu
umask 077
cd "$(dirname "$0")/../.."
test "$(uname -sm)" = 'Darwin arm64' || { echo 'Requires Apple Silicon macOS' >&2; exit 1; }
test -f dist/panel/collectors.js || { echo 'Build the isolated panel first' >&2; exit 1; }
headers=$(node -p 'require("node:path").resolve(process.execPath,"../../include/node")')
test -f "$headers/node_api.h" || { echo 'Matching Node headers required' >&2; exit 1; }
out=.corpus/ts-observer
mkdir -p .corpus
mkdir "$out" || { echo 'Use a fresh comparison directory' >&2; exit 1; }
node_modules/.bin/tsc --target ES2022 --module NodeNext --moduleResolution NodeNext \
  --strict --noUncheckedIndexedAccess --skipLibCheck --rootDir scripts/process-observer \
  --outDir "$out" scripts/process-observer/*.ts
xcrun clang++ -std=c++17 -O2 -Wall -Wextra -bundle -undefined dynamic_lookup \
  -I"$headers" scripts/process-observer/darwin.cc -o "$out/darwin.node"
codesign --verify "$out/darwin.node"
