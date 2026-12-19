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

Run `cargo run --release -p koko-store --example profile_store_hot_paths` with KOKO_DB unset because the example replaces its target. With 300 short threads and one 1,000-turn thread (120,000 events), the activity loop took 83.39 ms, cold fold 220.15 ms, side state 30.50 ms and full replay 146.91 ms. The clone, extend and size workload took 35.46 ms. Standalone serialization to a vector took 22.87 ms. The daemon counts bytes through a writer, so measure that exact path before changing cache accounting. Batch 1 made no store or daemon edits.

Prioritize focused presentation capture on an uninterrupted desktop and correlate layout with presentation stalls. Investigate the A2 gap with visibility and event timestamps. Preserve row selection, scroll anchors and exact cache limits. The verifier covers client tests, desktop and mobile typechecks, mobile tests and focused desktop topology tests. Cross-platform checks and release builds remain for CI.

## Batch 2 on top of 57911245

### Activity summaries and recovery

| Workload | Before | After | Interpretation |
| --- | ---: | ---: | --- |
| All 301 activity summaries, initial lookup | 91.478 ms | 85.257 ms | A cache miss still projects task history |
| All 301 activity summaries, repeated lookup | 91.478 ms | 4.961 ms | 18.4× faster for this loop |
| Subscribe / unsubscribe RPCs for 200 simultaneous lag notices | 200 / 200 | 1 / 1 | 99.5% fewer on one open subscription |
| Unchanged warm restore, transcript payload writes | 1 | 0 | Reads still update cache recency |
| Warm cache flush, 600 blocks | 4.65 ms | 0.32 ms | Single synthetic sample, excludes startup |

The release store example above times both implementations in the same process against 120,000 events. The old loop averages five passes, the new loop measures one empty-cache pass then averages twenty more. SQLite pages can already be warm. The daemon still computes children and pending requests on every list. The store retains up to 4,096 summaries and checks the indexed sequence of the latest task or provider binding. At capacity, new thread IDs pay the full fold. Tests compare the result against full projection after text, completion, restart, stale thread metadata and late root binding. The query plan test guards the partial index. The full RPC and cold application startup have other costs.

The client now records replay progress with a monotonic clock and checks the deadline when the timer fires. It keeps a separate overall timeout. Concurrent lag signals share one follow-up, including signals that arrive while a subscribe answer is pending. Run `node packages/koko-client/tests/transport-perf.mjs` against both revisions. The fake socket checks that all 50,000 frames reach the handler. Separate network events can still require additional recoveries. This test cannot establish the cause of a specific user's disconnect.

The warm restore sample used mocked RPCs for 20 projects and 300 threads with real scratch SQLite. An unchanged cursor can reuse a disk copy. A new page, a snapshot, a prefetched entry or an updated transcript can still write. The startup regression checks the actual scheduling and flush callbacks on an unchanged then modified transcript.

### Transcript rows and replay

Run `bun perf/transcript/row-prep.tsx 3000` from apps/gpuix. Use the same script on both revisions. It runs the real React transcript with a mock renderer, 60 loaded diffs, five warmups, 45 forced row passes and 30 diff toggles. The headless renderer reports that native material backing is unavailable. These numbers measure client work only. The cache uses weak references to turn objects and checks both timestamps for pauses. A time zone change replaces the cache. Rewinds share a prompt lookup built only when needed.

| Workload in ms | Before median | After median | Before p95 | After p95 |
| --- | ---: | ---: | ---: | ---: |
| Row recomputation, 3,000 turns | 15.723 | 12.317 | 22.668 | 19.385 |
| Toggle one loaded diff, 3,000 turns | 15.382 | 9.778 | 20.235 | 16.585 |
| Mount, 3,000 turns | 397.4 | 431.4 | — | — |
| Replay, 50,000 events | 155.04 | 79.09 | — | — |
| Same events outside replay | 74.70 | 71.42 | — | — |
| Row recomputation, 100 turns, heavy build load | 6.230 | 4.487 | 11.427 | 18.614 |

Results use the median of three runs per revision in AB, BA, AB order, including the median of per-run p95s. The final 3,000-turn series ran during Clippy. Two earlier series under changing load had baseline row medians of 46.13 and 48.82 ms versus 25.94 and 12.28 ms. The 100-turn test ran during concurrent builds. Mount time increased by 34 ms in the final series and the short chat had a worse tail. Recheck both on an idle host before attributing either to the patch. The repeatable evidence is strongest for fewer requests and avoided writes.

### Windows background telemetry

Two runs of `bun perf/audit-stream.ts` in production mode with scratch data, the second with `--minutes=2`. Both kept the release dialog closed. Rust compilation was active. No foreground capture or change to the native renderer.

| Observation | Run 1 | Run 2 |
| --- | ---: | ---: |
| Shell / linked conversation, ms | 3653 / 3684 | 3593 / 3596 |
| Frame interval p95, ms | 32.90 | 36.32 |
| Intervals over 33 ms | 24 | 37 |
| Render / layout p95, ms | 26.70 / 19.73 | 27.49 / 23.23 |
| Last marker delay, ms | 656 | 643 |
| Process CPU delta, seconds | 3.17 | 3.47 |
| Working set change, MiB | +13.7 | +12.2 |

In run 1 the maximum send delay was 1.55 ms and the slowest of 34 paint checks took 14.33 ms. The 7.8-second outlier did not recur. The new timing fields distinguish a delayed producer from a slow automation round trip. Marker delay includes text reveal and polling. User input latency and displayed FPS remain unmeasured here. The 16.7 ms frame budget was missed and layout remains expensive. The earlier startup samples were taken under different load, so no startup improvement is established.

In run 2 the app completed 26 turns in 121 seconds. Working set reached 264.2 MiB at 60 seconds, 257.6 MiB at 121 seconds and 248.7 MiB after 60 seconds idle. Handle counts were 1,279, 1,279 and 1,280. The idle minute consumed 1.58 CPU seconds including sampling. Memory remained above the pre-stream 216.5 MiB. Longer sessions, a quiet paired presentation run, real-device mobile rendering and an unstable network trace are still needed.

### Batch 2 verification

The scorer selected T3 Full Gate, risk 100/100. The final complete Windows workspace run used an isolated Cargo target and the repository's nextest CI profile for one retry and full failure reporting. The default run had stopped at the first failure. Keep simultaneous builds of different checkouts isolated. The shared target once supplied an outdated store library to this daemon.

| Check | Result |
| --- | --- |
| `node scripts/dev-verify.mjs --run` | Formatting passed in 12.0 s, Clippy passed in 1.8 s from cache, workspace nextest failed in 1,452.7 s. Receipt confidence 0% |
| Rust workspace | 3,676 passed, 13 failed, 14 skipped. Nextest flagged one flaky and three leaky passes |
| Final focused Rust run | 271 passed in 29.8 s, covering store, daemon recovery, scheduling, worktree progress and driver login. Formatting passed and workspace Clippy passed again in 176 s after the final test edit |
| Shared client | 1,222 passed in 9.33 s. The 45 focused transport and replay tests passed in 2.25 s |
| Mobile | Typecheck and 877 tests passed in 116.9 s combined |
| Desktop | Typecheck passed in 9.9 s. Default Bun run had 3,367 passes, 38 skips and one artwork timeout in 96.58 s. Artwork passed separately. With the patched Windows addon selected via `NAPI_RS_NATIVE_LIBRARY_PATH`, `bun test --parallel=2` isolated each file and passed 3,477 tests with 31 skips in 41.44 s |

The verifier stops after a failed command. JavaScript suites ran separately. The CI-profile workspace run preceded the final Windows scheduler fixture correction. Its 13 failures break down as follows.

- The scheduler gate used batch-file syntax in an inline command. The corrected fixture passed. Restarting a peer missed the eight-second link deadline twice under parallel load but passed in the focused run. Keep the peer timing issue open.
- Four driver unit tests failed in ACP card paths, Antigravity account paths, edit path resolution and Pi compaction RPC order. Git's hung-worktree timeout test also failed.
- Six live integration tests failed across Antigravity streaming and resume, the OMP guide, two OpenCode turns and a native tool bridge. Installed provider CLIs can consume account quota. These failures were outside the edited production paths and have no paired baseline here.

No green full-gate result is claimed. Ubuntu and macOS parity, release and security workflows remain for CI. The focused benchmarks are manual. The regular test suites exercise the regression assertions.
