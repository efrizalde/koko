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
## Batch 3 on top of 6f70886f

### Results on Windows

| Workload | Before | After | Interpretation |
| --- | ---: | ---: | --- |
| Hung Git filter, five-second limit, cleanup and retry | 60.84 s, failed | 6.51 s, passed | 89.3% less elapsed time to finish the test. Other passing runs took 6.35 and 6.77 s. |
| Hidden history reads after a quick switch | 1 per switch | 0 per switch | Three trials per revision with the same 26-turn fixture. Visible reads stayed at one. |
| Switch away and back during an older-page request | 2 RPCs for the same page | 1 RPC | The regression fixture recorded 5 total reads before and 4 after. Two panes still consume one shared page. |
| Simultaneous loads with matching thread IDs on two machines | 0 remote reads | 1 remote read | Each pane receives only its own history. The extra read is required for correctness. |
| Windows process liveness check | 804.30 ms | 17.4 µs | Median of five paired probes of the same live PID under compiler load. |
| Script suite | 93/99 | 100/100 | Restored Windows counters and fixed the release fixture path. One new counter test. |
| Desktop artwork validation | 7.61 s, timed out | Three passes in 7.45, 8.72 and 5.72 ms | Separate test per set with unchanged assertions and five-second limit. The original also passed in isolation in 32 ms. No application speedup inferred. |

- Git uses a Windows job to stop filter descendants when a command times out or is cancelled. Assignment can fail under restrictive host jobs, in which case the previous tree kill remains the fallback. A new worktree can retain Git's initialization lock after forced termination. Recovery checks the original absence of the directory, canonical path, branch and exact lock reason before unlocking. It does not delete the branch or worktree. Regression coverage includes user locks and mismatched branches.
- The desktop cancels speculative history timers and releases prepared pages as a session loses its last visible pane. A returning user may need to fetch that page again. Requests already on the wire can finish. A quick return shares an unfinished request. Paging, error reporting, client selection and event replay use the pane's machine and session. This does not audit unrelated calls that infer ownership from a thread ID. The test covers reopening, reuse and demand loading. The 4 MiB serialized page limit limits retained data per page. Heap savings were not measured.
- Windows performance sampling now gets working set and CPU ticks for all simulated agents in one PowerShell call per sample. A two-agent check recorded 136,097,792 bytes, 171.875 ms CPU and zero orphans. The one-second request took a 3.16 s measurement window under compiler load. Use the reported elapsed time. PSS remains unavailable. These numbers describe simulated processes only.
- The driver tests exercise native paths and answer Pi idle probes while preserving stop order and a bounded wait. The release test converts the module URL into a native filesystem path. Neither changes application behavior.

### Windows process cleanup

A process trace showed tasklist.exe outliving a failed login fixture. Nextest reported an open stream twice, including once in isolation. The detached process cleanup thread now uses a zero-time wait on a Windows process handle. It closes the handle after each check and preserves the five-second grace period. A process that cannot be opened is treated as unavailable. Regression tests cover a live PID, an exited child whose handle is retained, launcher descendants and graceful termination.

A temporary optimized Rust harness alternated the old and new probes five times each against its own PID. The old checks ranged from 650 to 847 ms and the new ones from 14.8 to 43.1 µs. The result measures one poll. It cannot predict total login time. The login fixture passed twice without the open-stream warning after the change.

### Rendering and streaming

The proposed transcript loop rewrite was discarded. Across four alternating paired runs per size, median row recomputation went from 11.081 to 11.039 ms at 3,000 turns and from 1.679 to 1.814 ms at 100 turns. Host load varied. The gain at 3,000 turns was too small to justify the regression at 100 turns.

Two fresh runs of `bun perf/audit-stream.ts` used the Windows addon, a local fixture and background production settings at 1280 × 800. Neither opened the release dialog.

| Metric | Run 1 | Run 2 |
| --- | ---: | ---: |
| Shell / linked conversation, ms | 2284 / 2286 | 1421 / 1522 |
| Submitted frames per second | 76.1 | 64.5 |
| Submission interval p95, ms | 27.33 | 28.34 |
| Intervals over 16.7 ms | 199 of 502 | 208 of 426 |
| Intervals over 33 ms | 0 | 3 |
| Render / layout p95, ms | 12.07 / 8.92 | 13.74 / 9.92 |
| Last marker delay, ms | 636 | 645 |
| Maximum send delay / paint query, ms | 1.60 / 13.29 | 1.40 / 12.67 |
| Process CPU delta, seconds | 2.53 | 2.39 |
| Working set change, MiB | +13.8 | +13.0 |

The earlier 7.83 s marker outlier did not recur. Its cause remains unknown. Marker delay includes reveal and polling. Background submission rates cannot establish displayed FPS or input latency. Both runs exceeded the 16.7 ms frame budget at p95. Load differed from Batch 2, so these runs do not establish faster startup or rendering.

### Peer restart and reconnects

With the same eight-second link deadline, direct runs of `a_restarted_peer_is_dialed_again_at_once_not_after_its_backoff` passed 4/5 before and 6/6 after. Before, the four successes took 4.71–5.79 s and the failure took 16.26 s. After, the test took 5.02–6.65 s with no fixed 200 ms pause. These are whole-test times, including setup. The evidence supports improved reliability in this scenario. It does not establish faster typical reconnects.

A separate instrumented failure showed 30 dials to port 4173. The replacement listened on 4174, then missed the link deadline. This is consistent with exhausting the discovery rate limit, though the trace did not capture a 429. The trace was removed. A queued worker could reapply the saved network preference during shutdown. A draining listener could grant sessions that would close immediately. The worker now checks cancellation under the switch lock. The session and socket handlers refuse new peer work during shutdown, including an upgrade with a previously issued grant. A regression test exercises these paths while the listener remains reachable and checks that the saved setting survives. Backoff, rate limits and authentication remain intact.

The scope is peer restart. A separate cause of provider, mobile or primary-client disconnects could still present the same symptom. Collect the transport, close reason and retry interval from any recurrence before changing retry policy.

### Preference exchange and remote schedules, 20 December

A three-machine test saw the old keybinding after a sync. Waiting for actual file convergence still failed after 20 seconds. Inspection showed a lost-edit race. An unchanged snapshot could overwrite a file edited between observation and merge. The merge now validates incoming fields, returns early if none win, and checks only winning fields against disk. With no winners this removes the second disk scan and two metadata writes per merge. The initial observation still runs. No end-to-end timing improvement was measured for this path.

When the local value has changed, the next observation advances its clock above the incoming version. Two tests cover an unchanged exchange and a winning incoming field. The three-machine test observes creation, replacement and deletion through the regular worker. It passed in 4.59 s after the fix. A write by another program between the last read and replacement remains possible. These legacy preferences do not control desktop or mobile appearance.

Remote schedule moves failed intermittently with four concurrent tests. The harness ran two daemons and synchronous work on one thread, where a stall could exceed the 600 ms heartbeat deadline. The schedule fixtures now use two Tokio workers with daemon-sized stacks. Timeouts, assertions and production scheduling are unchanged. All 12 remote schedule tests passed in 35.63 s with four concurrent tests after this change. No trace proved heartbeat starvation was the only cause.

### Verification and coverage

- On Windows, the focused Git, driver and restart selection passed 102/102 in 43.29 s before the shutdown patch. The final network selection passed 72/72 in 43.59 s, including shutdown and restart.
- `node scripts/dev-verify.mjs --run --files …` for GPUIX passed typechecking in 25.9 s and Bun tests in 120.2 s with 3,378 passes and 31 skips. The scripts receipt passed 16 tests in 7.3 s. Both scopes scored 25/100, T1 Surgical, 85% local. All eleven verifier script suites passed 100/100 in 15.47 s. The shared client passed 1,222/1,222 in 10.19 s.
- Windows driver receipt, 15/100 T1 Surgical, 85% local. Formatting passed in 13.8 s, driver Clippy in 1.7 s, and all four process-tree tests in 7.71 s (382.2 s including build).
- The preference receipt scored 50/100 T2 Crate + Contract. Formatting passed in 19.3 s and daemon Clippy in 159.9 s. Nextest stopped at a remote schedule failure after 1,714 passes in 764.59 s, so that automated receipt remained at 0% local. A follow-up selection passed 737 of 739 in 240.22 s. Both failures were remote schedule fixtures. The host-key test also had an intermittent open-stream warning.
- After changing the schedule fixture, formatting passed and the 12 schedule tests passed twice. The second run included remaining modules, the host-key case and preference regressions, with 41/41 passes in 32.37 s and no open-stream warnings. The daemon security profile passed 16/16 in 4.46 s. Comparing names against the Nextest inventory verified a clean pass for each of 2,465 enabled daemon unit tests and four network integration tests across runs. Ten ignored tests were excluded. No single green full run was recorded. Clippy preceded the last test-only runtime change.
- The batch as a whole scored 100/100 T3, including Cargo.lock. Cross-platform, release and workspace gates remain outstanding. The six earlier live provider failures were not retried. CI includes workspace Nextest and the GPUIX suite on eligible changes. Windows process probes, the new script checks and native frame measurements still need explicit coverage. No CI workflow was changed.

## 20 December follow-up on concurrent streams and draft input

The comparison starts at 58c8030a. Workloads use synthetic data. The desktop,
shared client and daemon were measured separately. The numbers cannot be added
together to predict end-to-end latency.

### Where time went

| Workload | Before | After | Interpretation |
| --- | ---: | ---: | --- |
| 3,500 live tool deltas on two overlapping subscriptions | 7,000 frames, 2,090,786 B | 3,500 frames, 1,293,893 B | 38.1% less wire data, all 7,000 deliveries preserved |
| Sidebar wake checks on 3,500 unrelated updates with 100 threads | 350,000 visits | 0 after 100 initial visits | Rescan only when the thread list changes |
| React input, 100 KiB draft with attachment, two run medians | 21.29 / 19.78 ms | 0.92 / 1.15 ms | About 20x in this specific JS path. Plain text had no consistent gain |
| Timed cache saves, 16 threads and about 20 MB, Node, three runs | 33.8–50.1 ms maximum loop gap | 6.1–6.8 ms | One automatic serialization per task |
| Total time for those timed saves | 58–75 ms | 102–104 ms | More time for other work between saves |
| Explicit flush, synchronous portion | 44–47 ms | 57–63 ms | UTF-8 sizing adds cost. Flush still preserves close ordering |

The live protocol change requires opt-in and matching payload settings on
the same connection. Replay and older clients keep independent notifications.
The desktop still folds all events. A synthetic 3,500-chunk burst produced
one visible publication on the next frame. The 16-stream regression received
all 7,680 events across two cases, with zero hidden-session publications
and 120 visible publications over 120 ticks. Approvals, failures and
completion still publish immediately. Account listing shares the slow lane
with other expensive RPCs. Saturation tests check that standard requests and
interrupts can still proceed. Provider probe time itself did not improve.

A 3,500-event replay originally ran for about 152 ms without yielding.
An intermediate 128-event batch version measured up to 8.6 ms per slice
and 164–179 ms overall. The final implementation also checks elapsed time
after each event, yielding at 4 ms or 128 events on both live backlogs and
gap pages. One event can overrun this soft budget.

### Retained data

| Workload | Before | After |
| --- | ---: | ---: |
| 200 threads × 25 turn diffs | 5,000 entries, +3.19 MB heap | 1,024 entries, +1.16 MB heap |
| 1,000 patches × 16 KiB | 1,000 entries, 32.83 MB estimated | 256 entries, 8.42 MB estimated |
| 200 parents × 10 children | 200 entries, 1.30 MB estimated | 64 entries, 0.42 MB estimated |

Mounted rows can temporarily exceed retention limits. Parsed disk-cache
entries also have a 16 MiB serialized-size budget alongside the 16-entry
limit. Serialization size only approximates heap usage. Save timestamps
expire on subsequent writes after the throttle window and clear on deletion
or reset. These experiments do not establish a reduction in whole-app RSS.

### Native typing diagnosis

Windows background GPUIX fixture, 40 synthetic keys per case. These are
milliseconds from automation request to confirmed painted text, including
polling. They exclude keyboard hardware and monitor presentation. Rust builds
overlapped these first runs, so use them to locate stalls. Each p99 here is
effectively the slowest of 40 observations.

| Case | Baseline p95 / p99 | Before draft layout work, p95 / p99 |
| --- | ---: | ---: |
| Existing thread, idle | 24.7 / 25.3 | 26.5 / 27.7 |
| Selected tool stream, 3,500 events/s | 86.3 / 120.8 | 27.6 / 28.0 |
| Fresh draft, 16 workers, 3,500 events/s total | 391.9 / 440.4 | 252.1 / 290.3 |

Fresh draft layout alone still took 69 ms p95. Reducing the aggregate rate
to one event per second also reproduced the stall. This fixture cannot
attribute the problem to a particular provider. Neither input timing nor
WebSocket frame counts measure display FPS.
