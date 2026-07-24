#!/usr/bin/env bash
# Sweep em sizes: unhinted analytic (OFF) vs FreeType light-hinted raster.
set -euo pipefail
BIN="${1:-../gridfit_capture.exe}"
FONT="${2:-../fonts/RobotoFlex.ttf}"
GLYPH="${3:-a}"
printf '%5s %10s %10s %10s\n' em OFF_mean OFF_max ON_mean
for em in 8 10 11 12 13 14 16 18 20 24 28 32 40 44 48 52 56 60 64 96; do
  line=$("$BIN" "$FONT" --em "$em" --text "$GLYPH" --out /tmp/gf.bin 2>&1 | grep 'parity vs FreeType' || true)
  off=$(echo "$line" | sed -n 's/.*OFF mean=\([0-9.]*\).*/\1/p')
  on=$(echo "$line" | sed -n 's/.*Ours mean=\([0-9.]*\).*/\1/p')
  max=$(echo "$line" | sed -n 's/.*OFF mean=[0-9.]* max=\([0-9.]*\).*/\1/p')
  printf '%5s %10s %10s %10s\n' "$em" "$off" "$max" "$on"
done
