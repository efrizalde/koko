# Koko performance audit, Windows, 17 December 2026

Base 5b94fa01 with concurrent packaging, Mermaid and transcript edits left in place. Node 24.22.1, Bun 1.4.4. The installed CLI reports 0.2.8, the checkout 0.2.7. Installed daemon measurements cannot establish a checkout speedup. No production daemon was restarted. All times below are milliseconds unless stated otherwise.

## Foreground, DirectX and memory follow-up on 70c9077b

**Foreground streaming missed 60 FPS.** Two of five packaged captures passed the focus and duration checks. The other three lost focus and are excluded. This supersedes the earlier uncertainty about foreground FPS for these two captures only. Neither establishes performance for other screens, machines or devices.

### First reply and sustained streaming

The empty and loading branches in `src/Transcript.tsx` skipped two callbacks. Development React reported hook 175 changing from absent to useCallback, and production React reported error 310. The error boundary could recover, so checking only for visible text missed it. Moved both callbacks before either return. With the same corrected mock server, the old packaged executable failed the new hook check on first reply and the rebuilt executable passed. This is a correctness fix. The measurements do not isolate a frame-rate gain from it.

The scratch server in `src/pulls/verify.fixture.ts` advertised replay support but omitted the completion notification. It now sends events.ready, releases subscriptions on unsubscribe, shares an event sequence across listeners and gives successive turns distinct IDs. The production transport and its deadlines are unchanged. Runs with the old fixture missed markers at turns 61 and 66 and a hook-only rebuild missed one at turn 89. The latter disproves a consistent five-minute cutoff. The corrected run below completed, but the exact cause of the intermittent missed markers remains unproven.

### Windows DXGI, one composed flip swap chain

Each test started a new standalone Windows client with an empty profile, 1280 × 800, the local native addon, and a loopback fixture instead of a daemon. Packaging used the working tree including concurrent desktop changes. Debug sidecars were included but unused. No installer, updater or live account was involved. Each capture covered a six-second stream of 150 formatted deltas at 25 Hz. The benchmark sampled the foreground window at the boundaries and every delta. Very short focus changes between samples may escape detection. Other builds ran on the machine.

| Measurement | Capture A | Capture B |
|---|---:|---:|
| Displayed FPS | 45.74 | 47.79 |
| Display intervals / measured seconds | 268 / 5.859 | 284 / 5.942 |
| Display interval p50 / p95 / p99, ms | 16.71 / 33.42 / 33.45 | 16.71 / 33.42 / 33.46 |
| Display intervals over 33 ms | 83 | 72 |
| Native submissions/s including final reveal | 59.78 | 59.83 |
| Native render / layout p95, ms | 17.73 / 14.31 | 16.75 / 12.50 |
| Present calls / interval p95, ms | 351 / 33.66 | 356 / 30.38 |
| Time in Present p95, ms | 1.26 | 1.22 |
| Present to GPU completion p95, ms | 3.27 | 3.16 |
| GPU busy / GPU wait p95, ms | 2.11 / 0.55 | 2.12 / 0.70 |
| Present to display p95, ms | 30.46 | 30.62 |
| Last delta to painted marker, ms | 646 | 641 |
| Process CPU delta, seconds | 3.81 | 3.70 |

The most frequent delay was uneven submission. Of 194 gaps over 20 ms, 137 were followed by a second Present within 6 ms. A slow layout followed by a quick draw is consistent with these data. Establishing causality needs per-frame synchronization between native layout and DXGI traces. The render and layout measurements overlap and should not be summed.

Using [PresentMon's metric definitions](https://github.com/GameTechDev/PresentMon/blob/main/README-ConsoleApplication.md#csv-columns), the overlap estimate counts earlier calls whose TimeInMs plus MsRenderPresentLatency exceeds the next Present timestamp. It reached one outstanding frame at most, with overlap on 60 of 707 calls. All 28 gaps longer than 33 ms ended with zero earlier GPU completions outstanding. This cannot reveal exact driver queue depth or exclude waits earlier in an interval. A sustained GPU backlog looks unlikely. Prioritize profiling the layout and callback phases before changing the native swap chain. No change to synchronization, visual quality or animation rate shipped.

### Process startup and memory

Across all five fresh processes in the rebuilt foreground series the shell took 3,060 / 1,945 / 1,681 / 2,357 / 6,362 ms and the linked conversation took 3,512 / 2,562 / 1,850 / 3,066 / 6,577 ms. Medians were 2,357 and 3,066 ms. Focus is requested after startup so all five launches count here. In the fastest run the first module appeared at 577 ms, rendering began at 799 ms, fonts took 32 ms and render returned at 1,504 ms. These are new-process launches with unflushed OS caches. Host contention also produced launches over 10 seconds in separate regression checks. The fixture excludes actual history, real network and daemon startup.

The background packaged run sent 100 deltas at 25 Hz per turn, verified the last painted marker, then completed the message and turn. It completed 101 turns in 482 seconds after warmup. Windows process counters use decimal MB.

| Point | Working set | Private bytes | Handles | Cumulative CPU seconds |
|---|---:|---:|---:|---:|
| After warmup | 198.8 | 400.4 | 1,245 | 5.45 |
| Turn 13 | 225.1 | 449.2 | 1,240 | 38.48 |
| Turn 51 | 257.3 | 452.7 | 1,223 | 139.09 |
| Turn 101 | 240.7 | 466.3 | 1,230 | 281.95 |
| After 60 seconds idle | 230.0 | 450.6 | 1,230 | 283.70 |

The process used about 57% of one logical core while streaming and 2.9% during the idle minute, including automation. Private bytes remained 50.2 MB above warmup with the entire conversation still open. The samples fluctuate with host memory pressure. A longer repeated open / close test with heap attribution is needed to separate retained history from a leak.

### Android release on an isolated emulator

The x86_64 release APK was 51,244,937 bytes with a 7,841,404 byte embedded bundle. A separate Expo production export produced 9,327,478 bytes of Hermes bytecode from 2,503 modules in 457 seconds under compilation load. These outputs have different packaging steps. The size difference does not establish a saving.

Gradle assembled a scratch copy with the default local debug signature for the release variant in 22m16s on the successful attempt. Windows-specific build workarounds in the temporary copy normalized Expo's Android package glob, shortened the CMake staging path, set CMAKE_OBJECT_PATH_MAX to 200 and used Ninja 1.12.1 from Visual Studio with a private CMake copy. The original Expo prebuild looped in fdir and the SDK Ninja failed on long paths. The repository build configuration and installed SDK were left alone.

On a fresh API 37 x86_64 emulator with two virtual CPUs, 2 GB RAM, 1080 × 2400 and software graphics, Android reported COLD for all three measured launches. After each `am start -W -S -n dev.koko.mobile/.MainActivity`, a unique accessibility dump confirmed the disconnected home screen and window focus. An earlier series was excluded because Android System UI had stopped responding. The host was compiling Rust during the final series.

| Launch | Activity TotalTime | PSS / RSS in KiB | Janky / rendered frames | gfxinfo p50 / p95, ms |
|---|---:|---:|---:|---:|
| 1 | 2,603 ms | 111,587 / 245,972 | 13 / 19 | 57 / 2,150 |
| 2 | 3,501 ms | 111,640 / 245,868 | 17 / 17 | 73 / 3,050 |
| 3 | 3,055 ms | 111,403 / 245,732 | 13 / 16 | 65 / 2,350 |

The startup sample includes initial draws and very few frames. It cannot predict sustained scrolling FPS or real phone performance. The median activity launch was 3,055 ms and median proportional memory was 109 MiB. The emulator was stopped after testing. No paired-device chat, iOS or physical Android measurements were available.

The separate `node --experimental-strip-types perf/stream-replay.mjs` mobile simulation used 120 characters every 250 ms for 15 seconds. Existing pacing changed the synthetic p95 characters per update from 120 to 27, with 444 updates versus 61 and 160 characters pending before completion. This measures batching on a synthetic clock only.

### Reproduction

Run from `apps/gpuix` with the patched Windows addon. Set `KOKO_AUDIT_EXE` to the packaged Koko.exe for a standalone test or omit it for the source app. The scratch launcher in `src/requests/harness.ts` retains the profile and endpoint checks for both paths.

- Set `KOKO_PRESENTMON` to PresentMon 2.6.1 and run `bun perf/audit-stream.ts --foreground --gpu`. This brings the test window forward once. Keep it visible. Discard any sample without displayedFps. Raw CSV files are in the temporary directory.
- Unset `KOKO_PRESENTMON` and run `bun perf/audit-stream.ts --minutes=8` to repeat the memory test without taking focus.
- Run `bun test perf/bench/present.test.ts perf/bench/telemetry.test.ts` for overlap, gap and existing telemetry tests. Missing GPU measurements fail the GPU check.

### Verification for the foreground and memory follow-up

- **Risk** 25/100, T1 Surgical for the seven performance files and for the final 23-file checkout. Only the hook ordering in `578766c5` changes production behavior. It adds two callback registrations while empty or loading. The remaining changes are test fixtures, profiling and documentation.
- **Checks** Ran `node scripts/dev-verify.mjs` and `node scripts/dev-verify.mjs --run`. Final checkout typecheck passed in 8.8 seconds and Bun in 61.6 seconds with 3,015 passes, 31 skips and zero failures. The seven-file T1 run passed in 9.2 and 97.0 seconds respectively. A separate TypeScript check including the audit entry point passed, as did all six telemetry and overlap tests. Earlier runs during compilation had timeouts, a transient Windows lock error and recorder failures. Both final runs used the default test timeouts.
- **Confidence** 85% local for desktop. The earlier 47-file T3 run included concurrent Rust changes. Formatting passed in 40.6 seconds. Workspace Clippy stopped after 444.3 seconds on unused Windows test helpers in `crates/koko-drivers/src/login_refresh.rs`, leaving that receipt at 0%. The final scorer selected desktop only after concurrent commits. Workspace nextest, cross-platform and release CI remain unverified.

## Windows follow-up on 813c424a

The 19 Windows failures reproduced in a 22-test selection in 41.303 s. After the fixes, all 22 and a new loopback test passed in 36.026 s. The separate security profile passed 16/16 in 3.788 s. The original full-suite failure list below is historical. Other changes in the checkout continued during this work.

| Windows daemon test | Before | After |
|---|---:|---:|
| CPU and memory probe | failed at 4.114 s | passed in 0.102 s |
| Project identity and machine info | failed at 5.430 s | passed in 1.373 s |
| Session-bound browser route | failed at 0.669 s | passed in 0.606 s |

The memory and graphics query sometimes took 17–18 seconds outside the four-second budget. A timeout lost the entire result and the daemon cached it. The daemon now reads physical memory and display adapters through Windows APIs on a blocking worker. The registry CPU query remains time-limited. Display names can differ from CIM, duplicate names collapse and headless devices may be absent. The timings include test setup and the original failures are timeouts or errors, so ratios would misrepresent a speedup.

Windows previously tried to run lsof. It now checks established loopback sockets in the [Windows owner PID table](https://learn.microsoft.com/en-us/windows/win32/api/iphlpapi/nf-iphlpapi-getextendedtcptable), matching the peer address, port and process. A failed lookup denies access. IPv4 and IPv6 passed with the actual process and rejected zero and a wrong process ID. The other repairs were to tests, including absolute paths, Git line endings, browser callback quoting, PowerShell ACL module lookup, simulated missing checkouts and inherited database settings.

### Upgrade dialog and Windows display measurements

The upgrade dialog now measures wrapped links once and reuses their native layout while the conversation streams. Window width and UI zoom invalidate the measurement. Settings history retains its ordinary layout. An earlier experiment caching the whole viewport had incorrect scrolling and was discarded.

The scratch server now answers the held-message request with an empty list. Its previous error notification appeared over the app. After that correction, six interleaved runs at 1280×800 used the same 150 deltas at 25 Hz, in changed / original / original / changed / original / changed order. Each column shows the median of three runs. CPU time includes the sampling overhead.

| Upgrade dialog open | Original | Cached links |
|---|---:|---:|
| Layout p95, ms | 17.22 | 8.38 |
| Render p95, ms | 27.94 | 15.41 |
| Native submission interval p95, ms | 38.76 | 28.48 |
| Process CPU time, s | 3.56 | 2.56 |
| Final working set, decimal MB | 292.6 | 292.2 |
| Last marker delay, ms | 681 | 659 |

All six runs scrolled to the last link, focused it and dismissed the dialog via Escape. An additional 1150×820 check went from 125% to 100% zoom, with one two-line link and no overlap among the 36 rows at either size. The last link remained above the footer. A separate check confirmed that the Done button closed the dialog. Manual resizing across monitors and actual external URL navigation remain untested.

**Foreground FPS remains unverified.** During the comparison Windows kept another application in front in spot checks. The original benchmark requested focus but never verified it. Treat all older display rates in this report as observations with unknown foreground status, including the 59.5 median. The latest harness checks the test window at capture boundaries and on every delta. Both final smoke tests correctly reported foreground false and omitted displayedFps. It also checks for fixture errors and validates scrolling after capture. Repeat on an idle, dedicated Windows desktop with foreground true for the entire sample before drawing conclusions about the compositor. The 16.7 ms budget still needs work even at the submission stage.

### Follow-up verification

- **Risk** 100/100 (T3 Full Gate) for the 58-file checkout including concurrent protocol and desktop changes. The focused desktop receipt scored 25/100 (T1 Surgical).
- **Checks** Both dev-verify invocations ran. The full run stopped on formatting in the separate skill-discovery changes in `crates/koko-daemon/src/rpc.rs` after 11.4 s. The daemon passed `cargo check -p koko-daemon --tests` in 3m49s and `cargo clippy -p koko-daemon --all-targets -- -D warnings` in 4m10s. Nextest ran the 22 original failures and the new Windows loopback test with three jobs, followed by `cargo nextest run --profile security -p koko-daemon`. The desktop T1 run passed typechecking in 8.1 s and Bun in 76.4 s with 3,012 passes and 31 skips.
- **Confidence** The full verifier reported 0% local because it stopped at formatting. The desktop receipt reported 85% local. Workspace tests, cross-platform parity and release workflows remain outstanding. Only the targeted daemon selection and security profile were rerun after these fixes.

## Correction to the streaming results

The original 8.4–13.0 FPS samples did not check whether the release dialog was open. Do not use them as the baseline for ordinary chat or evidence of a DirectX bug. The same fresh-profile launch reproduced a visible dialog and 13.2 display changes/s, with p95 150.3 ms, render p95 25.0 ms and layout p95 17.2 ms. A control with the version already recorded reached 57.7/s and p95 16.8 ms. System load and display cadence varied.

The device ID was the only other saved preference in the reproduction. It was written before the delayed release check, making first launch look like an upgrade. The desktop now records the version on an empty profile before connecting. Existing installations still run the delayed upgrade check, including older profiles that have no version marker. The new startup check reads preferences synchronously and writes on first install. This does not fix an already-open dialog or change how ordinary returning profiles render.

Run `bun perf/audit-stream.ts` from apps/gpuix with KOKO_PRESENTMON set as described below. The default uses a new empty profile. Use `--upgrade` to seed an old version and wait for the dialog before sampling. The benchmark checks the saved marker and final dialog state. Six successful fresh launches after the fix had no release dialog. Two launches during an unrelated, incomplete workRun edit failed before rendering and were retried.

| Fresh launch after fix, six trials | Median | Range |
|---|---:|---:|
| PresentMon display changes/s | 59.5 | 45.9–66.4 |
| Display interval p95, ms | 33.4 | 33.36–33.43 |
| Shell ready, ms | 3,576 | 2,891–4,602 |
| Last marker delay, ms | 658 | 640–698 |
| Process CPU time, seconds | 3.30 | 2.89–3.86 |

The trace includes 8 ms and 17 ms intervals even though Windows reported 60 Hz during a separate check. Rates above 60 are trace estimates. The display did not sustain a 16.7 ms frame budget. These six runs include three with additional upgrade-only diagnostic code that did not execute on fresh launch. End working sets were 279–287 MB. Each sample covers a short stream and cannot establish long-session behavior.

The two upgrade checks reached 49.6 and 11.3 changes/s with display p95 of 50 and 267 ms respectively. The latter recorded layout p95 of 98 ms. Profiling the dialog without its 36 links reduced layout p95 to 8.5 ms in one diagnostic run. Keeping the links and caching the viewport gave inconsistent results, including incorrect scroll bounds in one experiment. The later link-only experiment and its checks are reported above.

## Findings ranked by impact

1. **Provider retries, confirmed in this conversation.** Twelve retry notices in the local event store through the initial inspection. Seven reported serverOverloaded, five reported responseStreamDisconnected. Eleven carried the explicit model capacity message, one reported Windows connection reset 10054. The Codex driver forwards willRetry notices. These are upstream errors. The shared live and restored transcript now distinguishes capacity from a broken link, preserving retry counts without displaying raw error details. No automatic model change or duplicate send.
2. **Chat frame pacing, high confidence on this machine.** The production React scratch window emitted 150 deltas at a requested 25 Hz. One build-free sample with the local addon reached the shell in 5,168 and the linked conversation in 5,463. Over 7.33 s to final painted marker, 513 submissions averaged 70.0/s. Intervals p50/p95/p99/max were 8.53/52.92/66.52/90.90. 145 exceeded 16.7 and 109 exceeded 33. Native render p95 was 50.17, including layout p95 38.98. CPU delta 5.73 s, working set 282.6 to 289.6 MB. CPU and memory snapshots include sampler overhead. The installed addon with the same checkout reached 68.4/s, p95 52.59, 106 over 33. This misses stable 60 FPS. The last marker arrived about 1.3 s after the nominal six-second stream, including smooth reveal and automation. A build-overlap run is excluded. Layout is a priority for native profiling. These numbers alone cannot attribute it to a specific component.
3. **History, release store benchmark.** Built in 4m33s. Synthetic SQLite data included 300 short threads and a 1,000-turn thread with 120,000 total events. Fixture setup took 33.98 s. Text append 0.217, threads list 1.38, per-thread activity loop 75.94, previews 14.85. Long thread cold fold 215.26, side state 21.74, runtime tasks 44.01, usage 14.18, pending questions 0.052, commands 0.038. Live projection 44.66, isolated fold clone 50.87 and size serialization 48.00. Independent trials cannot be summed. Full replay 516.07 versus bounded last 500 events 4.17 are different workloads. The store uses partial indexes for side state. Full replay still decodes owned events and JSON. Benchmark ran during other verification, so these are screening measurements. Profile projection clone and serialization under an isolated daemon before changing recovery or history semantics.
4. **Heartbeat and discovery, confirmed synchronous subprocess.** The installed daemon passed readiness. A local authenticated client handshake took 240.1, then 100 sequential daemon.info calls took 66.63 median, 146.91 p95 and 219.46 max during tests. rpc.rs launched hostname.exe on every call. An optimized Rust harness using the actual helper and NoWindow implementation measured 20 subprocess calls at 35.79 median and 39.73 p95. After caching the successful name, 100,000 warm calls averaged 57 ns including the returned String. This is the helper alone. Cold calls still spawn, failures retry, concurrent first reads may race. Windows retains the name until restart. Other platforms read on demand.
5. **Model picker, controlled synthetic benchmark.** Mobile ComposerOptions ran a full findModel scan for each choice. The literal ID index preserves the first duplicate, excludes the empty default and leaves variant resolution for selected models intact. For 2,000 rows the median full lookup pass fell from 6.90 to 0.30 including index construction. The component memoizes the index by catalog identity. It assumes catalog arrays are replaced when IDs change.
6. **Flapping WebSockets, reproduced independently.** After four brief verified connections, the old client opened socket five inside one second. Now it waits 2–4 seconds at that stage, with the existing jitter and cap. A connection stable for 20 seconds restores the 250–500 ms initial retry. Explicit network changes can still trigger immediate attempts. This trades some reconnect speed on unstable links for fewer handshakes. Heartbeat silence, replay limits, revocation and identity checks are unchanged.

## Search and rendering measurements

The desktop already had a folding cache. Moved it into the common search implementation used by mobile, with weak model keys, field invalidation and a 64-provider bound. Four ordered buckets preserve ties without per-result score objects or sorting. Results below use 120 calls including one cold call, 10% accented names and six broad queries. CPU is process CPU over the batch. RSS is a process snapshot, not a heap or leak measurement.

| Runtime, rows | Cold before → after | Median | p95 | CPU ms | RSS MB |
|---|---:|---:|---:|---:|---:|
| Node, 100 | 1.43 → 2.03 | 0.106 → 0.026 | 0.539 → 0.081 | below useful resolution | 80.4 → 77.9 |
| Node, 2,000 | 4.62 → 6.63 | 2.80 → 0.276 | 4.23 → 0.717 | 359 → 94 | 87.3 → 85.1 |
| Bun, 2,000 | 5.20 → 6.59 | 2.01 → 0.253 | 3.65 → 0.636 | 485 → 109 | 54.8 → 48.4 |

Cold search pays for the index. A repeat Node run reached 10.62 cold and 0.213 median. These are shared function results, not Hermes measurements or a desktop picker speedup.

The four-loader native fixture ran 180 sequential synthetic keys against the shared search function. Two baseline runs with the original shared module and two changed runs used native submission timestamps. Startup to automation readiness was 904/876 before and 900/1,020 after. Input to observed counter p95 was 17.57/17.74 before and 17.72/17.79 after. Submission rates were 119.9/108.5 before and 101.7/96.3 after, with interval p95 11.41/16.64 before and 17.53/17.99 after. No interval exceeded 33. Cadence varied substantially. This experiment shows no reliable visible gain and a possible cadence regression. It does not measure display scanout. The real desktop picker had a separate cache before this change.

## Other boundaries

- Installed CLI and Git process costs during tests, 11 trials each, median/max. Version 62.56/78.18, info 97.18/117.59, Git status 91.91/102.28 and diff stat 109.46/131.51. Git commands measure this checkout, not an entire checkpoint operation.
- Production-defined Bun bundle using Windows entrypoints, external native addon and resource plugin, without executable packaging. First and second builds 455 and 364. Main JS 9,604,801 bytes, Mermaid worker 1,017,014. Largest input modules include pele 729 KB, Hugeicons barrel 673 KB and React reconciler 408 KB. Input bytes precede tree shaking. Rebuild time does not measure hot reload.
- Rust client, protocol, Git, drivers, store and daemon compiled in the focused Cargo check. The CLI exercised daemon info and readiness. The Codex error branch and shared connection tests cover different links. Other provider services, physical mobile hardware, tailnet, long-duration leaks, GPU presentation, cold OS boot and development hot reload remain unverified. adb listed no devices.
- The previous static audit predates scoped composer snapshot caching, streamWordCount, selection gating and desktop search caching. BoundedMarkdown still splits growing text and collects definitions. The native measurements do not prove a JS parser bottleneck.

## Reproduction and scope

Run node packages/koko-client/tests/model-search.bench.mjs and repeat with bun. From apps/gpuix run bun perf/audit-frame.ts and bun perf/audit-stream.ts with the patched Windows addon. The latter uses the production React app and a scratch RPC fixture. Run cargo run --release -p koko-store --example profile_store_hot_paths with KOKO_DB unset because the example replaces its target. Use node scripts/dev-verify.mjs --run with Git for Windows OpenSSL first on PATH. Expo route declarations were regenerated locally. The mobile Lightbox source test accepts LF and CRLF. The Unix-only worktree fixture helper now shares its callers’ platform guard.

Changes cover daemon rpc.rs and orchestrator/worktree_tests.rs, shared client client.ts, models.ts and transcript.ts plus their tests and benchmark, desktop ModelPicker.tsx, removal of composer/modelSearch.ts, WorkWindow.test.tsx, native/frame-harness.ts and perf/audit-*.ts(x), mobile ComposerControls.tsx and attachment-budget.test.mjs. Existing unrelated worktree edits are excluded from attribution.

## Verification receipt

- **Risk** 60/100 (T2 Crate + Contract) for 29 worktree paths including concurrent changes.
- **Checks** Both scorer commands ran. The T2 run passed cargo fmt --all --check in 19.4 s and cargo clippy -p koko-daemon --all-targets -- -D warnings in 171.2 s. cargo nextest run -p koko-daemon failed after 448.4 s including compilation. The first failure uses /data/accounts/claude/a1 as an absolute Windows path. The verifier stopped there. The separate T1 run passed desktop pnpm typecheck (10.4 s), bun test (75.3 s, 3,001 passed, 31 skipped), shared Node tests (6.0 s, 1,136 passed), mobile pnpm typecheck (15.0 s) and pnpm test (23.5 s, 771 passed).
- **Confidence** The verifier reports 0% local for the failed T2 run, with downstream workspace and cross-OS checks left for CI. The JS-only receipt reports 85%. These numbers are verifier labels, not measured coverage.
- **Follow-up** With --no-fail-fast -j 4 the daemon ran 2,308 tests in 1,068.75 s, with 2,286 passes including the hostname regression, 22 failures and 10 skips. Nextest flagged two account login tests as leaky. This flag alone cannot diagnose a heap leak. Serial retry of the failures took 63.30 s and left 19 failures. Two machine info checks reported missing hardware memory data. No clean baseline daemon suite was run, so the remaining failures cannot all be classified as pre-existing.

### Original daemon failures and serial retest before the Windows fixes
- FAIL `account_commands::tests::a_directory_account_gets_a_direct_command_with_its_directory`
- FAIL `account_commands::tests::a_plain_secret_value_in_the_environment_also_uses_the_runtime_shim`
- FAIL `account_commands::tests::duplicate_and_reserved_names_are_reported`
- FAIL `account_commands::tests::regenerate_writes_shims_and_removes_renamed_or_removed_accounts`
- FAIL `account_commands::tests::secret_environment_uses_the_runtime_shim_and_never_reaches_a_file`
- FAIL `account_login::flow_tests::a_browser_login_offers_its_loopback_redirect_to_another_machine`
- FAIL `github::commit_push_tests::stage_unstage_and_discard_work_per_file`
- FAIL `github::commit_push_tests::stash_create_list_apply_pop_and_drop`
- FAIL `mcp_gateway::tests::a_scope_revoked_during_a_start_blocks_the_pending_call`
- FAIL `native_tools_mcp::tests::the_page_route_takes_only_a_session_token_from_the_process_holding_the_connection`
- FAIL `network::gap_tests::a_new_project_gets_its_repository_identity_and_machines_info_reports_it`
- PASS `network::group_sync::tests::repositories_added_on_both_machines_at_once_both_survive`
- FAIL `network::machine_info::tests::this_machine_reports_a_cpu_and_its_memory`
- FAIL `orchestrator::provision::tests::env_files_get_an_owner_only_acl_on_windows`
- FAIL `orchestrator::tests::a_worktree_fork_starts_from_the_boundary_files`
- FAIL `orchestrator::tests::diff_sources_compare_what_their_labels_say`
- FAIL `orchestrator::tests::file_restore_rewind_restores_the_tree`
- PASS `orchestrator::tests::schedule_remote_tests::a_group_schedule_goes_to_the_synced_group_while_its_repositories_differ`
- PASS `orchestrator::tests::schedule_remote_tests::a_run_on_an_older_machine_stays_started_and_says_why`
- FAIL `orchestrator::tests::schedule_tests::removing_the_file_retires_its_schedules_and_keeps_their_history`
- FAIL `policy::tests::a_restricted_caller_may_use_the_threads_own_folder_but_no_other`
- FAIL `provider_assets::tests::codex_accounts_share_history_and_keep_auth_private`

## Windows display and live text follow-up

The 70 submissions/s cited above did not establish visible FPS. With PresentMon 2.6.1, the baseline with unverified focus recorded **8.4 display changes/s** over 46 valid display intervals. The later build recorded **13.0 display changes/s** over 74 intervals spanning 5.69 seconds. The p95 stayed near 150 ms. The change takes effect after a 450 ms pause, outside most of the six-second display sample. Treat FPS variance as noise until a controlled native experiment isolates it. No stable 60 FPS or 10× app speedup was demonstrated.

| 1280 × 800, production React, local native addon | Before | Final |
| --- | ---: | ---: |
| Shell ready, ms | 3,197 | 3,773 |
| Last delta to painted marker, ms | 1,291 | 686 |
| Native submissions/s | 63.7 | 80.5 |
| Native submission interval p95, ms | 41.64 | 40.15 |
| Render / layout p95, ms | 28.23 / 20.38 | 32.10 / 24.27 |
| Display interval median / p95 / max, ms | 133.5 / 150.3 / 183.6 | 58.4 / 150.2 / 200.3 |
| Process CPU delta, seconds | 4.56 | 5.09 |
| End working set, MB | 289.6 | 292.8 |

These are single runs with variable system load. The first baseline used default GPU tracking. With GPU tracking off as in the final script, another baseline yielded 9.3 FPS and 150.2 ms p95, with a 1,295 ms tail. A separate alternating six-run test without PresentMon showed median tail **1,289 → 667 ms** and median tail renders **17 → 11**. The marker check polls painted text, so its timing includes automation. No CPU or memory win is established.

The reveal previously used its live rate until the very last character even after arrivals stopped. It now switches to the existing fast drain rate after one silent buffer window. Normal bursts retain the original easing. A long provider pause may expose the waiting state sooner. Completion, hidden windows and reduced motion still show the full target immediately. A deterministic 25 Hz regression covers ordinary gaps, a paused stream and resumption.

Controls rejected during profiling include caching the transcript wrapper and composer together, which left 72 submission gaps over 33 ms versus 38 in an initial baseline. A 33 ms text cadence drove 239–252 renders versus 130 at 66 ms with display p95 still near 150 ms. Disabling stream effects, switching to opaque material and bypassing transcript geometry caching each left display p95 at 150–167 ms. None of these controls shipped.

From apps/gpuix run `bun perf/audit-stream.ts`. Set KOKO_PRESENTMON to the absolute path of the [PresentMon 2.6.1 console executable](https://github.com/GameTechDev/PresentMon/releases/tag/v2.6.1) for a focused Windows run. It writes a PID-filtered CSV under the temporary directory. The [console metrics](https://github.com/GameTechDev/PresentMon/blob/main/README-ConsoleApplication.md) distinguish submissions and display changes. FPS uses positive MsBetweenDisplayChange samples divided by their total duration in seconds. NA rows contribute no display interval. The capture covers the active stream while native telemetry continues through the last marker. The capture cannot establish physical input-to-photon latency. Inspect compositor and GPU queue timing against the pinned GPUIX and Zed sources next. The available sibling checkout differs from the recorded pin.

The [pinned Windows renderer](https://github.com/efrizalde/zed/blob/ef86db875e3de55858fa2725b0e56fc6aaeb441d/crates/gpui_windows/src/directx_renderer.rs) calls Present(0). [Microsoft documents](https://learn.microsoft.com/en-us/windows/win32/api/dxgi/nf-dxgi-idxgiswapchain-present) that a newer queued flip can supersede an earlier one at this interval. The CSV records Composed Flip and sync interval zero. This is a reason to test native queue pacing in the fork, without assuming that sync interval alone caused the gaps.

Verification after the desktop change scored 25/100 T1 Surgical over 16 working files including 11 unrelated edits. Typecheck passed in 9.8 s and Bun passed in 82.7 s (3,002 passed, 31 skipped). Local confidence was 85% with GPUIX and release checks left to CI. Both native reveal modes passed. The subsequent Windows fixes and focused rerun are recorded at the top.
