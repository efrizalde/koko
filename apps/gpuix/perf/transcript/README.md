# Stress a transcript with backlog and a live tail

The stand-alone fixture constructs either 1,000 or 3,000 turns in memory. Its scene contains Markdown, collapsible fences, tool activity, two code languages, images, and an optional streamed reply. It does not talk to the daemon or read private history.

Run the pairs under the UI lease after installing the pinned app dependencies and staging the addon. Validate copy, retained representation of pinned rows, scroll anchors, images, and sidebar behavior before taking timing. Keep a build-free window for the matched pair and preserve old evidence when redoing a rejected run.

Compare results by workload size and streaming state. If input or frame cadence changes, examine the diagnostic fields before treating a larger CPU/GPU figure as a regression. See [the common benchmark contract](../bench/README.md) for measurement limits.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Long transcript measurements</summary>

```sh
python3 perf/transcript/lease.py bun perf/transcript/slot-pair.ts 1000
python3 perf/transcript/lease.py bun perf/transcript/slot-pair.ts 3000
python3 perf/transcript/lease.py bun perf/transcript/slot-pair.ts 1000 stream
python3 perf/transcript/lease.py bun perf/transcript/remaining-checks.ts
python3 perf/transcript/lease.py bun perf/transcript/checks.ts
# After checks pass, in your reserved build-free quiet window:
python3 perf/transcript/lease.py bun perf/transcript/final-pair.ts 1000
python3 perf/transcript/lease.py bun perf/transcript/final-pair.ts 3000
python3 perf/transcript/lease.py bun perf/transcript/final-pair.ts stream
# Or take/release your turn in the shared quiet-order file automatically:
python3 perf/transcript/final-run.py
python3 perf/transcript/summarize.py
# Short ordered rerun of a rejected 3,000-turn pair, preserving old evidence:
python3 perf/transcript/retry-run.py
```

</details>
