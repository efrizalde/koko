# Choose the cheapest motion that does the job

Aim to finish work for 60 Hz within 16.7 ms, with room for 120 Hz near 8 ms. An idle scene should stop requesting frames. Measure actual draw work separately from intervals between submissions and physical display presentation.

| If the shape… | Start with | Cost model |
| :--- | :--- | :--- |
| Repeats without changing the document | A compositor-capable `paintAnimation` loop | On supported paths a settled loop runs in the compositor without app frames. |
| Moves, fades, scales, rotates, or blurs | `paintTransform` or retained `paintTranslate` | The native display callback maps retained paint rather than invoking React or layout each frame. |
| Has a press state | `paintTransform.press` | Native press feedback handles pointer state close to paint. |
| Changes measured width, height, or flow | A native tween through `motion` | Layout still runs. Keep a bounded transition and prefer the short path. |
| Cannot be expressed as a native effect | A bounded one-shot JavaScript update | React, layout, and paint can all run. Avoid this for a loop. |

Mount-time paint motion can move on its first visible frame. Use retained scopes for a later reversible move or exit, so returning to identity does not discard the state needed for a subsequent transition. Treat embedded web content separately: its host layer needs matching transforms, pointer regions, and clipping. Cached islands can replay layout-preserving motion while keeping focus and overlays scoped.

Respect reduced motion when changing collapse, hover, shell swaps, and zoom. Verify keyboard focus and link hit areas during the transition, with the app hidden, and on return from hidden. Native tween timing and physical presentation are different observations. Use the [desktop benchmark suite](../../perf/bench/README.md) and record whether a value came from layout, paint, submission, or compositor work.

The zoom surface preserves the image point under a cursor or pinch and clamps scaling and panning. Verify resize, fit, reset, and reduced motion on both normal and oversized content.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>paintTransform: scale, rotate, translate, opacity, blur on a whole subtree</summary>

```tsx
<div paintTransform={{
  initial: { opacity: 0, scale: 0.97, translateY: 4, blur: 2 },   // or false: start at `animate`
  animate: { opacity: 1, scale: 1, translateY: 0, blur: 0 },
  transition: { duration: DURATION.fast, ease: [...EASE.smoothOut] }, // seconds; cubic-bezier, y may leave [0, 1]
  keyframes: [{ offset: 0.6, scale: 1.02 }],                         // optional CSS-style stops
  origin: [0.5, 0.5],                                                 // fractions of the box
  generation,                                                         // bump to restart from `initial`
}} onMotionComplete={e => { if (e.motionGeneration === generation) done() }}>
  …
</div>
```

</details>

<details>
<summary>paintTransform.press: native :active</summary>

```tsx
<div paintTransform={pressTransform(!disabled)} onClick={…}>…</div>
```

</details>

<details>
<summary>paintTranslate: move a retained subtree</summary>

```tsx
<div paintTranslate={{ initial: false, animate: { translateX: 0, translateY: offset },
  transition: { type: 'spring', duration: 0.3, bounce: 0.05 } }}>…</div>
```

</details>

<details>
<summary>paintAnimation: native loops and one-shots on passive leaves</summary>

|  `kind` | On | Does |
|  --- | --- | --- |
|  `matrix` (`cycleMs`, `delayMs`) | div fill | The matrix-loader dot pulse (rest 22% → full at 15% → rest at 45%). |
|  `breathe` (`cycleMs`) | div fill or SVG | Opacity 1 → 0.45 → 1, ease-in-out. |
|  `shimmer` (`cycleMs`, `highlight`) | `Label` text | `.t-shimmer`: a soft band of `highlight` sweeps across the text, glyph by glyph (the live label, 2 s). Without `highlight`, a brightness pulse 1 → 1.6 → 1. |
|  `hue` (`cycleMs`) | div fill, SVG or `Label` | `hue-rotate(0 → 360deg) saturate(1.2)`; scene only (not composited). |
|  `rotate` (`cycleMs`) | square SVG | `animate-spin`. |
|  `pop` (`cycleMs`, `delayMs`) | text or SVG leaf | `t-pop` once on mount, then stops asking for frames. |
|  `stroke` (`cycleMs`, `delayMs`, `dash`, `ease`, `from`, `to`, `retarget`) | `<svg source>` | `t-check-draw` stroke draw-in, once; with `from`/`to`/`retarget` a ring that eases from value to value (`ringValue` in `success.ts`). |

</details>

<details>
<summary>paintAnimation: native loops and one-shots on passive leaves</summary>

```tsx
const loop = useLoopRunning(!REDUCED_MOTION)       // native/loop-visibility.ts: painted in its clip + window shown
<svg ref={loop.ref} source={ARC}
  {...(loop.running ? { paintAnimation: { kind: 'rotate', cycleMs: 1300 } } : {})}
  style={{ width: 14, height: 14, color }} />
```

</details>

<details>
<summary>Tier 2: native tweens (motion)</summary>

```tsx
<motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: h, opacity: 1 }}
  transition={{ duration: DISCLOSURE, ease: [...EASE.out] }} onMotionComplete={…} />
```

</details>

<details>
<summary>Reduced motion</summary>

```tsx
const enter = REDUCED_MOTION
  ? { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: DURATION.quick } }
  : { initial: { opacity: 0, translateY: 6, blur: 2 }, animate: { opacity: 1, translateY: 0, blur: 0 },
      transition: { duration: DURATION.fast, ease: [...EASE.smoothOut] } }
<div paintTransform={PATCHED_NATIVE ? enter : undefined}>…</div>
```

</details>
