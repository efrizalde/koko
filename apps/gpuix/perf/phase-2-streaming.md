# Phase 2 streaming measurements, 19 December 2026

Windows, base a7743c9e, Node 24.22.1, Bun 1.4.5. Both Phase 1 and the edited-files virtualization change are in the base. All workloads used synthetic data.

## Client work per update

Median and p95 in milliseconds. Each column gives the median of three runs per revision in AB, BA, AB order. A is the base, B includes this branch's changes. Reuse the same benchmark files on both revisions. The timer covers the grouping or projection call, excluding input construction, React, native rendering and network delivery.

| Operation | Median A | Median B | p95 A | p95 B |
| --- | ---: | ---: | ---: | ---: |
| Append a block, 100 settled turns | 0.1047 | 0.0162 | 0.1634 | 0.0304 |
| Append, 400 | 0.2488 | 0.0317 | 0.8515 | 0.0550 |
| Append, 3,000 | 2.1204 | 0.1009 | 3.8821 | 0.1857 |
| Replace text, 400 | 0.0108 | 0.0119 | 0.0210 | 0.0249 |
| Replace text, 3,000 | 0.0394 | 0.0402 | 0.0858 | 0.1339 |
| Reveal decision, growing 50 KB unbroken token | 0.4283 | <0.001 | 0.7337 | <0.001 |
| Mobile row projection, 400 turns, all collapsed | 0.1184 | 0.0780 | 0.3402 | 0.1755 |
| Mobile projection, 400 turns, 20 expanded | 0.1718 | 0.0696 | 0.4456 | 0.1946 |
| Mobile projection, 3,000 turns, all collapsed | 0.8885 | 0.5420 | 1.4302 | 0.9848 |
| Mobile projection, 3,000 turns, 20 expanded | 1.4513 | 0.4926 | 1.9685 | 0.6620 |

- Run `bun packages/koko-client/tests/transcript-grouper-perf.mjs` from the root. Each history has five blocks per settled turn, 150 single appends or 600 replacements. Appends with an unchanged prefix reuse settled groups and regroup the final turn. A different prefix, rewind or earlier turn falls back to rebuilding. Replacing text still scans the input. Its p95 increased by 0.048 ms at 3,000 turns. Ordinary prose reveal stayed below 0.001 ms on both versions. Long strings can pass the 12-code-point threshold without allocating a full code-point array.
- Run `node --experimental-strip-types apps/mobile/perf/turn-rows.mjs` from the root. Each turn has three blocks. After 20 warmups, 200 text replacements exercise cached rows and expansion state. The code checks expansion keys once per update and snapshots changes to handle in-place mutations. This is Node timing. Android and iOS frame rates remain unmeasured.

## Windows app

From apps/gpuix run `bun perf/audit-stream.ts` with the same patched Windows addon on both revisions. These were production React source launches using the Phase 1 local addon with the same fork pin. Each used a clean profile, loopback fixture, 1280 × 800 window, and 150 deltas at 25 Hz. The release dialog stayed closed. A preliminary build-overlap sample is excluded. Background measurements in execution order follow.

| Run | Shell ms | Linked ms | Submission interval p95 ms | Render p95 ms | Layout p95 ms | Final marker ms | CPU delta s | Working set growth MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A1 | 1642 | 1660 | 24.99 | 13.54 | 10.86 | 661 | 2.41 | 12.5 |
| B1 | 1566 | 1678 | 27.53 | 12.79 | 10.37 | 651 | 2.61 | 12.1 |
| B2 | 1611 | 1725 | 24.91 | 13.08 | 11.00 | 632 | 2.70 | 13.8 |
| A2 | 1591 | 1730 | 25.73 | 11.68 | 5.92 | 7834 | 2.08 | 17.1 |

The short prose scenario does little work on the optimized paths. Frame timing and resource samples show no consistent improvement. A2 had a very late marker with only four trailing renders. Its cause is unresolved. CPU and working set include the sampler. No input latency claim follows from marker timing.

For presentation, set KOKO_PRESENTMON to PresentMon 2.6.1 and add `--foreground --gpu`. One of two baseline captures held focus for at least 5.5 seconds. It averaged 67.15 displayed frames/s with p95 33.35 ms and 26 intervals over 33 ms. All four patched captures lost or lacked focus. A paired display comparison and sustained 60 FPS remain unverified.

## Store baseline and next steps

Run `cargo run --release -p koko-store --example profile_store_hot_paths` with KOKO_DB unset because the example replaces its target. With 300 short threads and one 1,000-turn thread (120,000 events), the activity loop took 83.39 ms, cold fold 220.15 ms, side state 30.50 ms and full replay 146.91 ms. The clone, extend and size workload took 35.46 ms. Standalone serialization to a vector took 22.87 ms. The daemon counts bytes through a writer, so measure that exact path before changing cache accounting. No store or daemon edits.

Prioritize focused presentation capture on an uninterrupted desktop and correlate layout with presentation stalls. Investigate the A2 gap with visibility and event timestamps. Preserve row selection, scroll anchors and exact cache limits. The verifier covers client tests, desktop and mobile typechecks, mobile tests and focused desktop topology tests. Cross-platform checks and release builds remain for CI.
