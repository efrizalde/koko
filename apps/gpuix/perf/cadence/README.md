# Separate frame cadence from idle animation

Use the existing combined addon and synthetic port 4334 daemon. Set `KOKO_FULL_RATE=1` and take each bounded UI lease in the same queued, build-free measurement window. Save the evidence outside the checkout.

The paired input run switches the `CADENCE_SOURCE` baseline while keeping the test surface, event sequence, and addon fixed. Compare integer dispatch skips independently from anything that changes layout or the product’s input path. The direct-view control avoids treating application-shell changes as native timing changes.

The idle-loop cases set up matrix, connection, task, and shimmer states. Test the native loop variant separately and log actual visible progress along with frame activity. A hidden or occluded window has different reporting semantics from a visible one. Use the [shared benchmark](../bench/README.md) for how to read CPU, frame intervals, and physical footprint.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Cadence and passive-loop controls</summary>

```sh
CADENCE_SOURCE=before CADENCE_INTEGER=skip KOKO_BENCH_DIRECT_VIEW=1 bun perf/cadence/quiet.ts bun perf/cadence/bench-pair.ts
CADENCE_SOURCE=after CADENCE_INTEGER=skip KOKO_BENCH_DIRECT_VIEW=1 bun perf/cadence/quiet.ts bun perf/cadence/bench-pair.ts
CADENCE_SOURCE=before bun perf/cadence/quiet.ts bun perf/cadence/loops.ts
CADENCE_SOURCE=after bun perf/cadence/quiet.ts bun perf/cadence/loops.ts
CADENCE_SOURCE=after CADENCE_NATIVE=1 CADENCE_LOOPS=matrix,connection,task,shimmer bun perf/cadence/quiet.ts bun perf/cadence/loops.ts
CADENCE_SOURCE=after bun perf/cadence/quiet.ts bun perf/cadence/original-harnesses.ts
```

</details>
