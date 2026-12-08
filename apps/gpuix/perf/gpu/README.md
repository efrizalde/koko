# Account for the work in a GPU submission

Use the `perf-gpu` scratch paths and daemon port 4335. Hold a bounded UI lease and check a shared build marker for the entire native updater run. The build helper uses four low-priority Cargo jobs and sends old check captures to external evidence.

Compare fixed scenes across three questions: how much work CPU preparation does, which draws reach the native renderer, and how much GPU time the workload uses. Native scene timestamps are submission observations. Samples tagged with diagnostics stay out of clean timing comparisons, especially when tracing changes the CPU cost you are trying to measure.

Keep the theme, viewport, renderer, display scale, and interaction fixed. The [backdrop experiment](../backdrop/README.md) and [cadence controls](../cadence/README.md) isolate two often-confounded causes.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>GPU submission cost</summary>

```
python3 perf/gpu/build.py
KOKO_DATA_DIR=/Users/mymac/projects/ade-gpuix-scratch/perf-gpu-bench \
KOKO_CLIENT_CONFIG_DIR=/Users/mymac/projects/ade-gpuix-scratch/perf-gpu-bench/client \
KOKO_BENCH_PORT=4335 KOKO_FULL_RATE=1 KOKO_BENCH_RPC_ONLY=1 \
KOKO_MEMORY_COUNTERS=1 KOKO_BENCH_COUNTERS=1 \
KOKO_BENCH_EVIDENCE=/Users/mymac/projects/ade/previews/gpuix/perf/gpu \
bun perf/gpu/quiet.ts bun perf/gpu/measure.ts acceptance
bun native/ui-lease.ts perf-gpu-visual bun perf/gpu/visual.ts
bun perf/gpu/quiet.ts bun perf/gpu/measure.ts diagnosis
bun perf/gpu/quiet.ts bun perf/gpu/measure.ts followups
bun perf/gpu/quiet.ts bun perf/gpu/followups.ts
KOKO_BENCH_STREAM_CATCHUP=1 bun perf/gpu/quiet.ts bun perf/gpu/gated.ts
pnpm exec tsc -p perf/gpu/tsconfig.json
```

</details>
