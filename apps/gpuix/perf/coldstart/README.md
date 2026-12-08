# Time a cold packaged launch

Use a disposable daemon on port 4336 and the recording proxy on 4337. This fixture derives deterministic IDs from the startup workload: 20 projects, 300 threads, twelve conversations with 1,000–2,500 turns, 32,076 total turns, and 162,126 events. It owns its scratch state and removes it on exit, with no provider turns.

Reserve building through `build.ts` so each build waits for the shared build and quiet-window markers. It runs nice 15, uses four jobs, and disables incremental compilation within the selected target. `package.ts` pairs the validated addon with the checkout’s daemon and CLI. Keep that identity fixed when you compare variants.

Compare process/cache-cold launch, warmed launch, and long-thread open separately. Declare the sample count, loaded history, and what each startup milestone measures. An application cache miss does not flush the operating-system filesystem cache. Keep visual captures and profiling separate from acceptance timing.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Cold startup and long-thread open</summary>

```sh
KOKO_COLDSTART_QUIET_LANE=perf-coldstart-final \
  bun perf/coldstart/quiet.ts bun perf/coldstart/final.ts
bun perf/coldstart/summary.ts
bun perf/coldstart/pixels.ts
```

</details>
