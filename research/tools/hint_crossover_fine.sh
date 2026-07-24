#!/usr/bin/env bash
set -euo pipefail
BIN="${1:-../gridfit_capture.exe}"
FONT="${2:-../fonts/RobotoFlex.ttf}"
GLYPH="${3:-a}"
printf '%5s %10s\n' em OFF_mean
for em in 50 51 52 53 54 55 56 57 58; do
  line=$("$BIN" "$FONT" --em "$em" --text "$GLYPH" --out /tmp/gf.bin 2>&1 | grep 'parity vs FreeType' || true)
  off=$(echo "$line" | sed -n 's/.*OFF mean=\([0-9.]*\).*/\1/p')
  printf '%5s %10s\n' "$em" "$off"
done
