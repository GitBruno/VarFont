# VarFont web demo

Static GitHub Pages site that runs the paper’s **order-1 knot-lattice morph** in the browser:

- **HarfBuzz.js** samples glyph outlines at cell corners (rare rebuilds)
- **WebGL2** ports of `recon.frag` / `curve.frag` reconstruct `base + Σ frac·Δ` every frame as uniforms
- Studio Dumbar–style kinetic choreography + live axis sliders

## Develop

```bash
cd web
npm install
npm run dev
```

Open the printed local URL. For a Pages-like base path:

```bash
npm run build
npm run preview
```

Preview serves at `/VarFont/`.

## Notes

- Requires WebGL2 + `EXT_color_buffer_float`
- Bundled font is copied from `../fonts/RobotoFlex.ttf` into `public/` (keep that the source of truth)
- Do not commit `node_modules/` or `dist/`
