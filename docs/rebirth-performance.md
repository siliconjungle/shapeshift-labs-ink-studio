# Inkwell Rebirth performance review

The CPU renderer spends most of its time projecting and rasterizing splats. The original function also handled the whole frame setup and compositing pipeline. A dedicated per-splat function lets V8 optimize the inner loops independently. It receives both the row ID and sorted position because deep and translucent layers use the latter to break ties.

Windward spent about a third of its scene construction profile in growth proximity checks. The scatter grid now uses nested numeric maps and skips empty planes and columns. It preserves signed coordinates, neighbor order and exact distance tests. This avoids building dozens of temporary strings per query.

## Reproduce

Use Node 20 or later and a trusted Inkwell Rebirth checkout at `314095458e01f5fe7919afcc0c519f9ad0f0874e`. The harness assembles that checkout's scenes in memory against the Studio under test. It needs no playtest download. Use the same harness on both revisions. Remove stale prebuilt bundles from the comparison by selecting development sources.

```sh
INK_STUDIO_DEVELOPMENT=1 node scripts/benchmark-rebirth.js ../inkwell-rebirth 5
```

The first JSON line records assembly and compilation. Subsequent lines contain timings, counts and hashes. Compare both SHA-256 fields across revisions. The harness checks every sample against a warm-up at the same scene seed and time. For transparency regressions, also run the deep compositing, cutaway and stable transparency tests.

## Measurements on 12 December 2026

Apple M2, Node 26.1.0. Timings in milliseconds at 320 × 180, pixel size 1 and scene time 1. Baseline Studio was `160d39bcac8611aa61f26c2be9791e5748462cb0`. Each scene ran once to warm up and five times for measurement. Values show baseline → final confirmation.

| Scene | Splats | Build median | Render median | Render mean | Render maximum |
| --- | ---: | ---: | ---: | ---: | ---: |
| Windward | 87,308 | 597 → 319 | 1,187 → 298 | 1,202 → 361 | 1,260 → 480 |
| Hermit | 84,799 | 1,818 → 1,800 | 758 → 169 | 776 → 192 | 809 → 278 |
| Garden | 328,439 | 4,036 → 4,047 | 2,391 → 731 | 2,392 → 742 | 2,405 → 780 |

All three scenes produced identical splat and RGB hashes. Five samples give the same nearest-rank p95, p99 and maximum. Every measured render still exceeds 50 ms. JIT warm-up matters, particularly for Windward, whose initial candidate median was 504 ms. These are CPU export timings. The Rebirth browser host has its own WebGL renderer.

## Next targets

1. Profile the distance-field evaluation and tube scans in Garden and Hermit. Their scene builds still take seconds. Preserve exact smooth-union ownership and seeded samples when testing tighter bounds.
2. Separate runtime delivery from the full development toolkit. The Rebirth assembly currently includes roughly 15 MB of Studio source. Measure parse and startup on fresh browser profiles and check worker imports before removing modules.
3. Benchmark graphics work with the game host's timer queries. JavaScript time inside a texture upload can include waiting for earlier draws. A shorter CPU sort alone cannot establish an FPS gain.
