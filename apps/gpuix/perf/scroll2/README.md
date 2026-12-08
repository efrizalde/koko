# Compare sparse and dense list ownership

The sparse path moves durable row IDs and measured heights into the native list summary. React mounts a buffered window and the few owners that still need focus, selection, or an overlay. Use `KOKO_SPARSE_LIST=0` on that same addon to measure the previous dense-slot topology. Both modes retain the earlier body-window and layout-cache work.

Build the addon only if the native patch changes, using the shared marker through the checks as well as compilation. Under separate UI leases, verify 30,000 variable-height rows, prepend and reorder anchors, a pinned row outside the main window, dock/dialog ownership, rail jumps, Unicode selection, both themes, and reduced motion. Include sidebar editing, drag, and tooltips when changing native row reuse.

The matched timing pass uses 3,000-turn transcripts and 30,000-row lists, identical 1,800-event 120 Hz input, ten seconds of warmup, and fifteen seconds of capture. Contrast normal scroll, fast fling, and settled idle. Keep screenshots and resource sampling separate.

### Identify the changed variable

The complete old-path control turns off both `KOKO_SPARSE_LIST` and `KOKO_MOTION_SYNC`. Use `motion-pair.ts` to separate reconciliation effects from row-observer replacement. `KOKO_SIDEBAR_ROW_OBSERVERS=1` brings the older position subscriptions back for diagnostics. The candidate retains a 768 px buffer. The 1,152 and 1,536 px trials expanded mount bursts and were rejected.

For the older-history/Home navigation panic, use the short `reproduce-cache.ts` diagnostic separately from acceptance timing. A cached fragment can replay only with preceding prepaint and paint state plus a matching rollback generation. The [original regression record](https://github.com/efrizalde/koko/blob/02d1cca354ff20ef49ed8233d8b61922ab179adc/apps/gpuix/perf/scroll2/README.md) records the intermediate controls.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Sparse native lists</summary>

```sh
python3 perf/scroll2/build.py
bun perf/scroll2/validate.ts
bun perf/scroll2/quiet.ts bun perf/scroll2/final.ts
python3 perf/scroll2/counts.py
```

</details>
