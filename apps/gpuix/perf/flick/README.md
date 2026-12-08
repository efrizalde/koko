# Measure a fast fling from input to submitted scene

This experiment compares GPUI’s display-paced scheduler with the addon's eager test-support loop. Use the same addon for both and set `KOKO_INPUT_FRAME_DRAW=0` for the earlier behavior. Keep row identity, height hints, formatting, anchors, and native wheel accumulation constant.

Run through the build reservation and queued UI lease. Establish that the active display is awake and unlocked. Load all history before the timed fling, give each variant the same window and input sequence, and log slow interval attribution separately from screenshot evidence. Preserve the existing anchor, copy, rail, row-owner, and drag assertions alongside the screenshots.

The candidate changes when a dirty scene is drawn. It adds neither a timer nor a new rendered-data cache. See the [sparse list workload](../scroll2/README.md) for what controls row ownership under fast input.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Fast-fling scheduling</summary>

```sh
# Fair build reservation; marker covers update.sh and every native check.
# Uses one own target, four low-priority build jobs and scratch data.
python3 perf/flick/build.py

# Waits for the lane's queued quiet turn and an unlocked, awake screen.
# Two same-addon variants, three windows each, all history loaded for fling.
FLICK_DEFAULT_PAIR=1 FLICK_PAIR_LABEL=continuous-final bun perf/flick/quiet.ts bun perf/flick/pair.ts

# Native timing and every slow-interval correlation remain separate from pixels.
python3 perf/flick/attribute.py perf/bench/results/continuous-final-0.json /Users/mymac/projects/ade/previews/gpuix/perf/flick/attribution-final-before
python3 perf/flick/attribute.py perf/bench/results/continuous-final-default.json /Users/mymac/projects/ade/previews/gpuix/perf/flick/attribution-final-after
python3 perf/flick/summarize.py continuous-final default

# Existing rail, copy, row-owner, list-anchor and drag assertions, plus pixels.
# Each app batch has a bounded UI lease and scoped caffeinate assertion.
python3 perf/flick/verify.py

pnpm typecheck
pnpm exec tsc -p native/tsconfig.json
pnpm exec tsc -p perf/bench/tsconfig.json
pnpm exec tsc -p perf/flick/tsconfig.json
bun test ./src
bun test perf/bench/model.test.ts
```

</details>
