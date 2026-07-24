#!/usr/bin/env bash
set -euo pipefail
MP="${1:-../morph_probe.exe}"
FONT="${2:-../fonts/RobotoFlex.ttf}"
GLYPH="${3:-a}"
printf '%5s %8s %8s %8s\n' em max mean rms
for em in 8 10 12 13 16 20 24 28 32 48 64; do
  line=$("$MP" --quality "$FONT" "$GLYPH" "$em" /tmp/q.bin 2>&1 | grep 'quality:' || true)
  max=$(echo "$line" | sed -n 's/.*max \([0-9.]*\).*/\1/p')
  mean=$(echo "$line" | sed -n 's/.*mean \([0-9.]*\).*/\1/p')
  rms=$(echo "$line" | sed -n 's/.*rms \([0-9.]*\).*/\1/p')
  printf '%5s %8s %8s %8s\n' "$em" "$max" "$mean" "$rms"
done
