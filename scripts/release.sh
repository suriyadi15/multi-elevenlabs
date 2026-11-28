#!/usr/bin/env sh
# Cross-compile every supported platform into dist/ and write SHA256SUMS.
#   ./scripts/release.sh
set -eu
cd "$(dirname "$0")/.."
command -v bun >/dev/null || { echo "bun is required" >&2; exit 1; }

mkdir -p dist
for target in bun-linux-x64 bun-linux-arm64 bun-darwin-x64 bun-darwin-arm64; do
  asset="mel-${target#bun-}"
  echo "→ $asset"
  bun build --compile --minify --target="$target" src/index.ts --outfile "dist/$asset"
done

cd dist
if command -v sha256sum >/dev/null; then sha256sum mel-* > SHA256SUMS; else shasum -a 256 mel-* > SHA256SUMS; fi
echo
cat SHA256SUMS
