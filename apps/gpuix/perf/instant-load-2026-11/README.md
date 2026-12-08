# Count the work between clicking a thread and seeing it

Issue 248 uses a disposable daemon under `.scratch/gpuix` on ports 4420–4429. Leave the directory out of source control. Each test seeds 20 projects and 1,000 threads, with 4-, 200-, and 3,000-turn targets and roughly 15,000 events in the largest one. It never starts an agent.

The meter instruments the real client and socket factory. The baseline replays the old GPUIX RPC sequence, while the candidate imports cursor, cache, and open-flow code. Request and frame counts matter alongside elapsed time, especially when opening a thread for a second time or scrolling for older history.

Run loopback, the 40 ms / 20 Mbit/s synthetic remote link, and the native window as different scenarios. For the historical baseline app, reconstruct the pinned source tree and apply just the trace marks listed in the command notes. Record real Mac and iPad observations independently of the simulated link.

For a direct remote route, copy the same seeded daemon data and fixture manifest to a scratch host. Pair through a scratch client, then compare its elapsed time from `thread-click` to `thread-first-content`. For relay results, set up separate test peers and confirm the selected route says relay before comparing `liveMs`. A bandwidth proxy does not exercise peer forwarding. Save RTT, route, host versions, and hardware beside every number.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Commands</summary>

```sh
bun perf/instant-load-2026-11/fixture.ts --daemon <old>            # once; --force rebuilds
# Headless, loopback:
bun perf/instant-load-2026-11/bench.ts --daemon <old> --flow current --label baseline
bun perf/instant-load-2026-11/bench.ts --daemon <new> --flow instant --label after
bun perf/instant-load-2026-11/bench.ts --daemon <new> --flow instant --label after-nolinger --linger 0
bun perf/instant-load-2026-11/bench.ts --daemon <old> --flow instant --label after-olddaemon --linger 0
# A remote stand-in: 40 ms round trip, 20 Mbit/s each way, through linkProxy:
bun perf/instant-load-2026-11/bench.ts --daemon <old> --flow current --label baseline --rtt 40 --mbps 20 --runs 5 --warm 3
bun perf/instant-load-2026-11/bench.ts --daemon <new> --flow instant --label after --rtt 40 --mbps 20 --runs 5 --warm 3
# In the app (window in the background, KOKO_NO_ACTIVATE=1). The baseline runs origin/main's apps/gpuix from a
# copy (git archive of apps/gpuix, packages, scripts, assets and Cargo.toml, with this checkout's node_modules and
# native/build linked in, <old> copied to the copy's target/debug, and the three trace-mark edits of src/perf/startup.ts,
# nav/history.ts and state.ts applied) through --app:
bun perf/instant-load-2026-11/app-bench.ts --daemon <old> --label baseline --app <copy>/apps/gpuix/src/main.tsx --warmup
bun perf/instant-load-2026-11/app-bench.ts --daemon <new> --label after --warmup
# Before/after table:
bun perf/instant-load-2026-11/summary.ts perf/instant-load-2026-11/results/baseline.json perf/instant-load-2026-11/results/after.json
```

</details>
