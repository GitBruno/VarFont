# Bundled fonts

## RobotoFlex.ttf

- **Source:** https://github.com/googlefonts/roboto-flex (`fonts/RobotoFlex[GRAD,XOPQ,XTRA,YOPQ,YTAS,YTDE,YTFI,YTLC,YTUC,opsz,slnt,wdth,wght].ttf`)
- **License:** SIL Open Font License 1.1 (see `LICENSE` in this folder)
- **Why bundled:** Roboto Flex is a high-axis parametric variable font (13 axes), which is exactly
  the target case for this project's variation-morphing renderer. Bundling it makes the example,
  the `bench` target, and the test suite all start from the same known font so benchmark numbers are
  reproducible across machines.

The file was renamed from its upstream bracketed filename to `RobotoFlex.ttf` for path simplicity;
its contents are byte-identical to the upstream variable font.

## JetBrainsMono.ttf (web TUI)

- **Source:** https://github.com/JetBrains/JetBrainsMono (`fonts/variable/JetBrainsMono[wght].ttf`, v2.304)
- **License:** SIL Open Font License 1.1
- **Why:** The demo panel is a character grid — kerning is not possible there.
  A variable monospace face fills each cell evenly. The wordmark stays on Roboto Flex.
