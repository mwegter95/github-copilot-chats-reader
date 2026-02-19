#!/usr/bin/env bash
set -euo pipefail

OUT_DIR="releases"
mkdir -p "$OUT_DIR"

if [ ! -d "dist" ]; then
  echo "No dist/ directory found. Run 'npm run dist' first to build installers."
  exit 1
fi

echo "Copying built artifacts from dist/ to $OUT_DIR"
shopt -s nullglob
copied=0
for f in dist/*; do
  echo "Copying $f -> $OUT_DIR/"
  cp -R "$f" "$OUT_DIR/"
  copied=$((copied+1))
done

if [ $copied -eq 0 ]; then
  echo "No artifacts found in dist/."
else
  echo "Copied $copied artifacts into $OUT_DIR."
fi
