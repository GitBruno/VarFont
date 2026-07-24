# VarFont rendering benchmark

- **Date:** 2026-06-30 15:02:08
- **Font:** `../fonts/RobotoFlex.ttf`
- **GPU:** Intel(R) RaptorLake-S Mobile Graphics Controller
- **Vendor:** Intel
- **GL:** 3.3.0 - Build 32.0.101.7082
- **GPU timer:** GL_TIME_ELAPSED
- **Frames:** 120 measured (+30 warmup)

| config | cull | em | glyphs | FPS | wall ms (mean) | wall p95 | blend ms | raster ms | gpu ms | glyphs/s |
|---|---|---|---|---|---|---|---|---|---|---|
| static-cache | on | 48 | 46 | 7713 | 0.130 | 0.289 | 0.000 | 0.004 | 0.028 | 354811 |
| static-cache | on | 96 | 46 | 11184 | 0.089 | 0.164 | 0.000 | 0.003 | 0.047 | 514455 |
| static-cache | on | 160 | 46 | 9844 | 0.102 | 0.203 | 0.000 | 0.004 | 0.074 | 452830 |
| morph-exact-cpu | on | 48 | 42 | 204 | 4.902 | 6.006 | 3.640 | 0.771 | 3.346 | 8569 |
| morph-exact-cpu | on | 96 | 42 | 205 | 4.888 | 5.899 | 3.620 | 0.759 | 3.070 | 8592 |
| morph-exact-cpu | on | 160 | 42 | 198 | 5.040 | 6.023 | 3.669 | 0.793 | 3.892 | 8333 |
| morph-exact-cpu | off | 48 | 42 | 202 | 4.963 | 5.957 | 3.686 | 0.781 | 3.198 | 8463 |
| morph-exact-cpu | off | 96 | 42 | 160 | 6.253 | 7.604 | 3.636 | 0.779 | 6.280 | 6717 |
| morph-exact-cpu | off | 160 | 42 | 70 | 14.216 | 17.321 | 3.697 | 0.882 | 14.281 | 2954 |
| morph-exact-gpu | on | 48 | 42 | 199 | 5.027 | 6.279 | 3.742 | 0.847 | 2.637 | 8355 |
| morph-exact-gpu | on | 96 | 42 | 200 | 5.001 | 5.969 | 3.710 | 0.844 | 2.646 | 8399 |
| morph-exact-gpu | on | 160 | 42 | 198 | 5.061 | 6.059 | 3.685 | 0.833 | 4.136 | 8299 |
| morph-exact-gpu | off | 48 | 42 | 196 | 5.095 | 6.360 | 3.709 | 0.856 | 3.325 | 8244 |
| morph-exact-gpu | off | 96 | 42 | 156 | 6.422 | 7.896 | 3.667 | 0.858 | 6.468 | 6540 |
| morph-exact-gpu | off | 160 | 42 | 70 | 14.337 | 17.938 | 3.897 | 1.064 | 14.404 | 2929 |
