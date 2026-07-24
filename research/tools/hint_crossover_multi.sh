#!/usr/bin/env bash
set -euo pipefail
BIN="${1:-../gridfit_capture.exe}"
FONT="${2:-../fonts/RobotoFlex.ttf}"
for GLYPH in a e g m H O; do
  echo "=== glyph ${GLYPH} ==="
  "$(dirname "$0")/hint_crossover_sweep.sh" "$BIN" "$FONT" "$GLYPH"
done
