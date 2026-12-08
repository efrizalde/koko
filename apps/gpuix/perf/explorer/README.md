# Reproduce a scrolling Explorer

Launch a disposable daemon on 4323, isolate `KOKO_DATA_DIR` and `KOKO_CLIENT_CONFIG_DIR`, and seed the cases from the GPUIX directory. Use the installed pinned dependencies and addon. Some historical baseline variants were prepared with the old desktop source. Run those controls only with their documented source revision.

`wheel.m` produces precise AppKit events at 120 Hz independently of rendering. It sends contact, exponential momentum, and reversal to GPUIView’s real scroll handler without moving the hardware pointer. After a ten-second warmup, the timing run offers 1,800 events over fifteen seconds.

| Control | What to compare |
| :--- | :--- |
| Labels beginning with `baseline` | Reload the Explorer source at `ef2251e2` or a pinned `EXPLORER_BASE_REF`. Use a process per scene when AppKit is likely to backlog. |
| `EXPLORER_COMBINED=1` | Restore the whole tree after a file search. Compare only to runs with the same mode. |
| `EXPLORER_MAGNITUDE=30` | Cross the rich-row buffer repeatedly. |
| `EXPLORER_PROFILE`, `EXPLORER_VISUAL`, or `EXPLORER_LIFECYCLE` | Record diagnostic sampling, screenshots, or native document counts apart from timing. |
| `EXPLORER_IDLE=1` | Compare footprint after closing the final file and letting the process idle. |

Read offered-to-handler and input-to-CPU-paint separately. The first includes queue and handler time, the second ends at CPU construction following native dispatch. Frame timestamps record native submissions. Neither measure establishes display latency or proves a physical trackpad result. Reject a run that overlaps a native build and report queued or undelivered events. Evidence excludes the daemon and WindowServer.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Explorer scroll reproduction</summary>

```sh
clang -dynamiclib -fobjc-arc -framework AppKit perf/explorer/wheel.m -o perf/explorer/wheel.dylib
bun perf/explorer/seed.ts
EXPLORER_SCENES=tree bun native/ui-lease.ts perf-explorer bun perf/explorer/run.ts final-tree
EXPLORER_SCENES=preview.md bun native/ui-lease.ts perf-explorer bun perf/explorer/run.ts final-preview
EXPLORER_SCENES=long.md,long.ts,minified.ts,large.json bun native/ui-lease.ts perf-explorer bun perf/explorer/run.ts final-source
EXPLORER_SCENES=long.ts,preview.md EXPLORER_COMBINED=1 EXPLORER_IDLE=1 bun native/ui-lease.ts perf-explorer bun perf/explorer/run.ts final-combined
EXPLORER_SCENES=tree EXPLORER_MAGNITUDE=30 bun native/ui-lease.ts perf-explorer bun perf/explorer/run.ts final-fast-tree
bun native/ui-lease.ts perf-explorer bun perf/explorer/checks.ts
```

</details>
