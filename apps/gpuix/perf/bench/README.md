# GPUIX benchmark reference

Use this harness when two changes need a controlled native window and a common dataset. The original `baseline-ef2251e2` report is archived outside the checkout; its three repeats are historical rather than measurements of today’s app.

## Build a matched workload

The seed creates 300 threads in 20 projects, 20 tasks, and 20 notes. Long transcripts have 1,000 or 3,000 turns with Markdown, tables, code, diffs, tools, and images. The Git project has 2,400 root files and a 10,000-file directory. The list model includes all threads while using its ordinary eight-row project slice. A fixture manifest preserves daemon-generated IDs across runs.

Prime the original preview workloads with the 1,776-line Markdown file and 3,000-line TypeScript file. The 2 MiB inputs are stress controls that exceed normal preview behavior. The long PR uses a local fake server and a 2,400-line patch. Synthetic streaming applies production events at 25 requested deltas per second and records the actual rate, without starting a harness.

## Choose evidence by the question

| Question | Scenario |
| :--- | :--- |
| How fast can an empty window or warm profile show data? | App-ready, package startup, long-thread open, and earlier-history paging |
| Does a busy screen fall behind input? | Native thread, sidebar, file, PR, or Explorer scroll with measured delivered work |
| What does sitting idle cost? | Settled Home and thread modes, with composer focus parked and no moving caret |
| What happens as a reply arrives? | Deterministic synthetic stream and recorded output cadence |
| How do window materials affect repetition? | Alternating material configurations with matched scene and input |

Packaged startup needs existing daemon and CLI build outputs. Run the normal source case if they are absent. Never compare source and packaged startup as though they shared the same first task.

## Read a native timing report

Use `KOKO_FULL_RATE=1` and record any additional flags. By default the AppKit injector emits process-local precise events with distinct contact and momentum phases. It calls the target view’s handler to preserve delivered work. Historical NSWindow routing delivered only 239 of 600 offered events in one probe. The direct route delivered all 600. Fractional getters separately corrected integer rounding that otherwise turned some wheel movement into zeros.

`KOKO_BENCH_INTEGER_WHEEL=1` and `KOKO_BENCH_DIRECT_VIEW=0` restore the diagnostic controls. Compare requested and handled packets, distances, zero-motion events, and actual stream cadence before comparing resource figures. A rejected injection can fall back to the bounded automation wheel path and must be labeled. CPU paint and native submission are proxies, not display or hardware input latency.

Reserve UI and build-free windows, log render/layout time, sample total CPU and GPU separately, and check orphan process and cold/warm state. Preserve raw timestamps, calculate intervals from them, and compare median and tail results against the same offered work.

### Read the numbers over a matched interval

Warm active and idle scenes for ten seconds. The shared harness records three independent 15-second endpoint windows, sampled as CPU time delta, AGX per-process GPU milliseconds, and physical footprint. The daemon and WindowServer are outside these desktop totals. A WebKit control includes its browser and adopted web, networking, and GPU processes. A derived average GPU cost per submission is not a per-frame GPU duration.

Use scene timestamps for p50/p95/p99 and the 16.7 ms and 33 ms gap counts. A settled thread requires loaded state plus 250 ms of unchanged painted text. An older-history result needs a lower sequence and actual painted content. Neither rule proves every logical row was mounted. Native paint reads may see clipped runs and bound visibility rather than guaranteeing it.

The comparator treats movement under three CPU percentage points or one millisecond of frame p95 as noise. A changed input backend or over 5% offered-rate difference flags an unmatched run. Inspect per-run distributions instead of declaring a win from those thresholds alone.

### Add instrumentation without contaminating the result

Use `KOKO_FRAME_COSTS` for render/layout spans and `KOKO_BENCH_COUNTERS=1` for one bounded traversal after the sampling interval. Per-list native row counts are more direct than React wrapper counts. Bridge deltas upstream and downstream of the UI-thread hop should distinguish waited commands, drawn frames, and callback-only frames. An unavailable gauge stays null. Opt into Metal counters with `KOKO_MEMORY_COUNTERS=1`.

For live reply experiments, `KOKO_BENCH_STREAM_HISTORY` loads all 1,000 turns in bounded pages, `KOKO_BENCH_STREAM_SCROLL` adds native input, and `KOKO_BENCH_STREAM_CATCHUP` governs delayed producer catch-up. Check actual delivered deltas. A locked or asleep screen invalidates an active capture. Use the existing lease assertion rather than changing system lock settings. Intentional settled or clipped controls may legitimately submit zero frames.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Shared GPUIX benchmark</summary>

```sh
bun perf/bench/run.ts --runs 3 --label baseline-ef2251e2
bun perf/bench/run.ts markdown-scroll code-scroll explorer-scroll --runs 3 --label after
bun perf/bench/compare.ts perf/bench/results/baseline-ef2251e2.json perf/bench/results/after.json
bun perf/bench/scenario.ts thread-scroll             # one result document on stdout
bun perf/bench/run.ts pr-summary pr-changes thread-scroll markdown-scroll code-scroll --webkit --runs 3 --label desktop-webkit
bun perf/bench/run.ts markdown-scroll --runs 1 --seconds 5 --warmup 10 --profile --label diagnose
bun perf/bench/profiles.ts /path/to/profile-*.txt
bun perf/bench/structural.ts  # headless 300 / 3,000 / 10,000 row mount counts
KOKO_BENCH_COUNTERS=1 bun perf/bench/run.ts explorer-scroll --runs 1 --label counts
```

</details>
