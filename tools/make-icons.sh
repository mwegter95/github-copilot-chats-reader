#!/usr/bin/env bash
set -euo pipefail

# Simple helper to generate mac `.icns` and Windows `.ico` from a source image.
# Requires `sips` and `iconutil` (mac) and `convert` (ImageMagick) for .ico generation.

SRC=${1:-}
if [ -z "$SRC" ]; then
  echo "Usage: $0 path/to/logo.(png|jpg)"
  exit 2
fi

if [ ! -f "$SRC" ]; then
  echo "Source file not found: $SRC"
  exit 2
fi

OUT_DIR="build/icons"
mkdir -p "$OUT_DIR"

echo "Converting $SRC -> $OUT_DIR/icon.png"
sips -s format png "$SRC" --out "$OUT_DIR/icon.png" >/dev/null

echo "Generating iconset for mac (.icns)"
ICONSET="$OUT_DIR/icon.iconset"
rm -rf "$ICONSET"
mkdir -p "$ICONSET"

sizes=(16 32 64 128 256 512)
for size in "${sizes[@]}"; do
  sips -z $size $size "$OUT_DIR/icon.png" --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  if [ $size -lt 512 ]; then
    sips -z $((size*2)) $((size*2)) "$OUT_DIR/icon.png" --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
  fi
done

if command -v iconutil >/dev/null 2>&1; then
  iconutil -c icns "$ICONSET" -o "$OUT_DIR/icon.icns"
  echo "Created $OUT_DIR/icon.icns"
else
  echo "iconutil not found — skipping .icns creation. Run on macOS to generate .icns from the iconset."
fi

if command -v convert >/dev/null 2>&1; then
  echo "Generating .ico via ImageMagick"
  convert "$OUT_DIR/icon.png" -resize 256x256 "$OUT_DIR/icon_256.png"
  convert "$OUT_DIR/icon.png" -resize 128x128 "$OUT_DIR/icon_128.png"
  convert "$OUT_DIR/icon.png" -resize 64x64 "$OUT_DIR/icon_64.png"
  convert "$OUT_DIR/icon_256.png" "$OUT_DIR/icon_128.png" "$OUT_DIR/icon_64.png" "$OUT_DIR/icon.ico"
  echo "Created $OUT_DIR/icon.ico"
else
  echo "ImageMagick 'convert' not found — skipping .ico creation."
fi

echo "Done. Look in $OUT_DIR"
