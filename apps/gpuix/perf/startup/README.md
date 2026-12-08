# Observe startup, restored drafts, and history paging

The test fixture owns a disposable daemon on 4324 plus a proxy on 4325. It creates 20 projects, 300 threads, 32,076 turns, and 162,126 events. The default restoration opens a 2,500-turn thread. No real provider runs.

From GPUIX, use the lease and fixture wrapper around `measure.ts`. Keep `KOKO_FULL_RATE=1`, opaque windows, and the addon consistent. Use `--packaged` for release-shaped startup, `--open-thread` to open another 2,000-turn thread, or `--history` to fetch an earlier page. Resource runs warm ten seconds and sample fifteen. `--visuals` is a separate capture.

`--active` replays indexed wheel input with a 32-packet outstanding bound. Configure the offered rate with `KOKO_STARTUP_INPUT_HZ` and record actual input and acknowledgments. The 30 Hz matched control avoids the saturation previously seen with a 60 Hz offer. A 120 Hz backpressured result is diagnostic evidence only.

`KOKO_STARTUP_TRACE=1` enables timeline marks. Compare `KOKO_HISTORY_PREFETCH=0` with speculation enabled and use `KOKO_STARTUP_HISTORY_DELAY_MS` to insert delay in the test proxy. Separate application-cold startup from warmed projection caches and OS filesystem behavior. CPU paint text is a visibility proxy rather than a physical display measurement. Raw frame timestamps and intervals are separate fields.

Use the published result helpers for cold runs, interleaving, parity screenshots, frame repair, and final before/after batches. The final batch expects the saved baseline app and candidate. Daemon profiling and build verification have independent entry points and stay outside timing windows.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Startup and history workload</summary>

```sh
KOKO_TEST_DAEMON="$PWD/../../target/debug/kokod" \
  bun perf/startup/lease.ts -- bun perf/startup/fixture.ts -- \
  bun perf/startup/measure.ts /absolute/evidence/after-dev.json
```

</details>
