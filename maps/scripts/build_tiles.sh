#!/bin/bash
# Cuts the terrain JPEGs into the tiles src/globe.js streams when the view is close.
#   build_tiles.sh SOURCE.jpg LEVEL      e.g. etopo-8k.jpg 1, etopo-16k.jpg 2
# Each tile is TILE px of map plus a 16 px margin, cut by jpegtran without
# re-compression (16 px is the JPEG block size at 2x2 chroma subsampling).
set -euo pipefail
src=$1 level=$2 tile=512 margin=16
out="$(cd "$(dirname "$0")/.." && pwd)/data/tiles/$level"
mkdir -p "$out"
cols=$((2 ** (level + 3))) rows=$((2 ** (level + 2)))
for ((y = 0; y < rows; y++)); do for ((x = 0; x < cols; x++)); do
  x0=$((x > 0 ? x * tile - margin : 0)) y0=$((y > 0 ? y * tile - margin : 0))
  x1=$((x < cols - 1 ? (x + 1) * tile + margin : cols * tile)) y1=$((y < rows - 1 ? (y + 1) * tile + margin : rows * tile))
  echo "$((x1 - x0))x$((y1 - y0))+$x0+$y0 $out/$x-$y.jpg"
done; done | xargs -P 6 -L 1 sh -c 'jpegtran -copy none -optimize -crop "$1" -outfile "$2" "$0"' "$src"
