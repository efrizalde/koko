# Attribute memory that stays after closing content

Use the shared benchmark dataset and a scratch daemon. Keep owned build reservations and UI leases, and confirm no orphan app or daemon contributes to the result. Measure physical footprint alongside the relevant native and JavaScript counters. RSS reports a different quantity.

Open and close one controlled surface at a time. Compare before open, at peak, after close, and after the measured idle interval. Group results by the component that could still own the allocation: native document cache, retained row, images, embedded web process, renderer, or JavaScript heap. A high-water allocator commitment is different from a live retained document.

The lab scripts exercise repeatable transcript, source-file, image, preview, and editor workloads. Preserve the closed and reopened states as well as visual parity. If counts fall but footprint remains elevated, capture allocation categories before asserting a leak.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Native memory residency</summary>

```sh
export KOKO_DATA_DIR=/Users/mymac/projects/ade-gpuix-scratch/perf-memory
export KOKO_CLIENT_CONFIG_DIR="$KOKO_DATA_DIR/client"
export KOKO_URL= KOKO_TOKEN=
# Optional override; default is this task's original-workspace evidence folder.
export KOKO_MEMORY_EVIDENCE=/Users/mymac/projects/ade/previews/gpuix/perf/memory
bun perf/memory/lab-run.ts after
bun perf/memory/run.ts after
bun perf/memory/visual.ts after
```

</details>
