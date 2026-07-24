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
