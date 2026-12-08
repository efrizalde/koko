# Record a reproducible desktop screenshot

Use the [desktop screenshot command](../README.md#develop) for the current native client. Prefer a seeded scratch daemon and separate client storage. Capture the screen after its fixture-specific ready state and state the operating system, appearance, window dimensions, and whether the example uses an actual or synthetic project.

The remaining visual fixtures cover notes, tasks, sidebar and image states. Reuse their supported GPUIX entry points and verified capture helpers. Keep interactive actions in the same seeded scenario when comparing two screens. Refuse a capture when an overlay obscures the test target or different layout state invalidates a pair.

## Keep Tauri comparisons in historical context

The former visual-pair tool ran one native GPUIX view and one Tauri/WebKit view at equal logical dimensions, then produced side-by-side shots and a heatmap. The Tauri scripts were removed with that app. Some historical commands below need the old checkout.

Visual differences between native and WebKit include text rasterization, baseline rounding, layer opacity, and native input geometry. Compare measured layout before assuming a difference in pixel color is a regression. For historical screencaptures, note which helpers read the foreground window and which depend on a live proxy. Settings captures cannot be recreated from an expired proxy address.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Historical Tauri comparisons</summary>

```sh
cd apps/gpuix
bun scripts/visual-pair.ts notes-gallery tasks-list --theme both --keep
bun scripts/visual-crop.ts notes-gallery dark 52 90 620 300   # stacked zoom, Tauri over GPUIX
node visual/measure.mjs notes-gallery dark '.note-card-title'   # Tauri rect + computed type
bun scripts/visual-pair.ts --down                               # stop the scratch daemon and Vite
```

</details>

<details>
<summary>State-delta checks</summary>

```sh
bun scripts/visual-pair.ts settings-hover settings-focus pulls-hover --state-delta --theme both --fresh
bun scripts/visual-pair.ts --rescore --theme both --out /path/to/existing/pairs
bun scripts/visual-delta-check.ts
```

</details>
