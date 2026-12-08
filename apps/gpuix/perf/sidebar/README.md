# Measure the project rail during real interactions

Fixtures start a disposable daemon at 4327 and use 4328 for the cold proxy. They seed 300 threads across 20 projects, including twelve conversations with 1,000–2,500 turns. The existing pinned addon is sufficient, and fixture teardown owns only the seeded state and its daemon.

Verify a large jump and return, inline project editing, group expansion, nested child threads, menus, drag landing and cancellation, and a thirty-trial tooltip sweep. Repeat in both themes. A separate settled capture checks visual parity without changing the timed path.

The paired run interleaves baseline, intermediate, and candidate over settled, active, and mixed expanded/collapsed states. Join the shared quiet-order queue, keep each UI lease under 295 seconds, and release only your own marker. Report actual observed input, frame cost, CPU use, and load or render ownership with the variant.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Sidebar workload</summary>

```sh
clang -dynamiclib -fobjc-arc -framework AppKit perf/explorer/wheel.m -o perf/explorer/wheel.dylib
bun perf/sidebar/fixture.ts bun perf/sidebar/verify.ts
bun perf/sidebar/package.ts
bun perf/sidebar/quiet.ts bun perf/sidebar/fixture.ts bun perf/sidebar/final.ts
bun perf/sidebar/quiet.ts bun perf/sidebar/final.ts --cold-fixture
```

</details>
