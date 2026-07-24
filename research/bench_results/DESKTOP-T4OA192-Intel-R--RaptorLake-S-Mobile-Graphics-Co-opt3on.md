# VarFont rendering benchmark

- **Date:** 2026-06-30 14:57:22
- **Font:** `../fonts/RobotoFlex.ttf`
- **GPU:** Intel(R) RaptorLake-S Mobile Graphics Controller
- **Vendor:** Intel
- **GL:** 3.3.0 - Build 32.0.101.7082
- **GPU timer:** GL_TIME_ELAPSED
- **Frames:** 60 measured (+15 warmup)

| config | cull | em | glyphs | FPS | wall ms (mean) | wall p95 | blend ms | raster ms | gpu ms | glyphs/s |
|---|---|---|---|---|---|---|---|---|---|---|
| static-cache | on | 48 | 46 | 7502 | 0.133 | 0.293 | 0.000 | 0.005 | 0.027 | 345086 |
| static-cache | on | 96 | 46 | 9272 | 0.108 | 0.225 | 0.000 | 0.003 | 0.046 | 426512 |
| static-cache | on | 160 | 46 | 7967 | 0.126 | 0.238 | 0.000 | 0.004 | 0.069 | 366471 |
| morph-exact-cpu | on | 48 | 42 | 184 | 5.446 | 6.182 | 4.219 | 0.812 | 4.147 | 7712 |
| morph-exact-cpu | on | 96 | 42 | 189 | 5.305 | 6.596 | 4.101 | 0.832 | 3.892 | 7917 |
| morph-exact-cpu | on | 160 | 42 | 190 | 5.256 | 6.193 | 4.063 | 0.819 | 3.847 | 7991 |
| morph-exact-cpu | off | 48 | 42 | 193 | 5.184 | 6.222 | 4.010 | 0.814 | 3.114 | 8102 |
| morph-exact-cpu | off | 96 | 42 | 161 | 6.229 | 7.593 | 4.080 | 0.860 | 6.180 | 6743 |
| morph-exact-cpu | off | 160 | 42 | 72 | 13.931 | 17.230 | 4.010 | 0.915 | 14.019 | 3015 |
| morph-exact-gpu | on | 48 | 42 | 149 | 6.695 | 10.525 | 4.877 | 1.397 | 2.700 | 6274 |
| morph-exact-gpu | on | 96 | 42 | 185 | 5.395 | 6.301 | 4.127 | 0.948 | 3.463 | 7785 |
| morph-exact-gpu | on | 160 | 42 | 181 | 5.510 | 6.838 | 4.174 | 0.949 | 4.003 | 7622 |
| morph-exact-gpu | off | 48 | 42 | 190 | 5.275 | 6.070 | 4.112 | 0.849 | 3.157 | 7962 |
| morph-exact-gpu | off | 96 | 42 | 157 | 6.373 | 8.748 | 4.023 | 0.949 | 6.366 | 6590 |
| morph-exact-gpu | off | 160 | 42 | 71 | 14.065 | 17.524 | 4.041 | 1.043 | 14.142 | 2986 |
