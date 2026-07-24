# ImVarFont engine snapshot

Vendored reference implementation used by the VarFont research harness. Split into:

| Path | Role |
|------|------|
| [`morph/`](morph/) | FreeType outline extraction, knot-lattice morph, ImGui text API |
| [`gl/`](gl/) | GPU analytic coverage, atlas packing, morph reconstruction |
| [`gl/shaders/`](gl/shaders/) | GLSL sources (bodies only; version/precision prepended at compile) |

Built as the CMake target `imvarfont`. Provenance: [ImVarFont](https://github.com/GitBruno/ImVarFont) `develop` (paper-era).

## Shaders

Edit the `.glsl` files under `gl/shaders/`. CMake regenerates `gl/shaders_embed.inc` via [`research/tools/embed_shaders.py`](../../research/tools/embed_shaders.py) when Python 3 is available; the `.inc` is also committed so builds work without Python.

| File | Program role |
|------|----------------|
| `cov.{vert,frag}.glsl` | Signed-area edge accumulate |
| `fullscreen.vert.glsl` | Fullscreen triangle (resolve / curve / recon) |
| `resolve.frag.glsl` | Coverage → RGBA8 resolve |
| `loopblinn.{vert,frag}.glsl` | Loop-Blinn accumulate |
| `loopblinn_resolve.frag.glsl` | Loop-Blinn supersample resolve |
| `curve.frag.glsl` | Exact-area quadratic coverage (+ convex-hull cull) |
| `recon.frag.glsl` | GPU morph curve reconstruction |
