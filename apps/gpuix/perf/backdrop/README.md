# Compare backdrop kernels with a fixed scene

This experiment isolates GPUI’s scene-filter sampling from operating-system compositor material. The candidate precomputes weights for the existing filter taps. Large filters with device sigma above 8 keep the original 49 samples. Use `KOKO_BACKDROP_KERNEL=0` on the same addon to recover the legacy kernel.

Build from the GPUIX directory, then use the quiet-window wrapper for the paired captures. Keep transparency, geometry, scale, cadence, and animation settings constant. Use `final.ts details` for the deeper sample set and read performance alongside pixel comparisons. Diagnose dark/light or edge changes with the matching output rather than changing blur strength to make the pictures match.

The lane changes filtering work. It does not cache a captured backdrop or adjust how frequently the window draws. The [desktop performance index](../README.md) links separate material, timing, and submission experiments.

### Accept a sample only while its window can draw

Keep the capture wholly within the active hidden 2× display and guard both endpoints around a resource sample. Use the output in `window-guards.jsonl` to review the rejected window, bounds, and on-screen status. The tool retries occlusion without focusing the window. The standard 820-point content height leaves room for the 32-point title bar. Preserve rejected windows in raw output while computing accepted results only from the requested successful samples.

The persisted-idle control sets `KOKO_BENCH_PERSISTED_IDLE=1`, prevents the fixture refresh from recreating a running thread, settles 20 seconds, and measures three 15-second intervals. Prebuild the wheel helper before a quiet window. For the archived before case, `backdrop-before.node` must match SHA-256 `1145f7914ae87f5cedd5993fdced48f07ea09a3824aad781dcbd8d78d236a5f8` rather than a copy of the optimized addon.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Backdrop filter experiment</summary>

```
python3 perf/backdrop/build.py
bun perf/backdrop/quiet.ts bun perf/backdrop/final.ts
bun perf/backdrop/quiet.ts bun perf/backdrop/final.ts details
pnpm exec tsc -p perf/backdrop/tsconfig.json
```

</details>
