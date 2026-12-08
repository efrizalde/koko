# GPUIX native integration handbook

Koko builds the desktop addon from the GPUIX fork and the Zed submodule pinned together in [FORK](FORK). [VERSION](VERSION) identifies the upstream npm release. Changes to renderer behavior belong in the fork commits. The package bridge and declarations still have narrowly anchored JavaScript patches under `patches/` and the app’s pnpm patches.

## Match a symptom to its owner

| Symptom | Start in | Verify |
| :--- | :--- | :--- |
| Opening or resizing a panel drops children or stale geometry persists | Cached islands, host bounds recording, and deferred overlays | Cached and uncached rendering, hit targets, invalidation, and released owners |
| A long list jumps on prepend or reorder | Sparse list ownership, semantic keys, and GPUI summaries | Logical first visible row, measured height replacement, and pinned rows |
| Text wraps differently or selecting a link navigates | Markup and code paint, line ownership, and pointer hit testing | Empty, wrapped, clipped, selected, and occluded content in both themes |
| Focus vanishes in a popup after reopening | Handle sync before island/virtual-row build | Actual keys after root, popup, and virtual row mount |
| A filter or rounded overflow changes by platform | Metal, WGSL, and HLSL shader paths | Equivalent content masks, drop shadow, and popup clipping |
| Moving a window stalls or floods the loop | Native frame wake, window-state integration, and detached UI commands | Idle frames, motion during occlusion, and platform input cadence |
| Memory remains after views close | Native document owners, GPU heaps, and idle-release paths | Live counts and resident allocation categories before and after close |

<a id="changing-the-native-module"></a>

## Build from the exact fork pair

Retain the pinned revisions. An addon change first lands in the relevant fork. Renderer/shader changes belong under Zed, native host changes under GPUIX’s native crate. When the Zed commit changes, update its gitlink in the GPUIX fork and match both values in `FORK`. The updater checks the gitlink and refuses a mismatched pair. Use a scratch source override to validate unfinished fork code.

`update.sh` fetches or uses the configured source, builds, runs unit and capability checks, repairs platform artifacts where needed, signs local binaries, and checks that the addon can load. The upstream checkout and native build output are generated. Keep cold builders on an approved read route to the pins. A Metal change that also affects other renderers must carry matching WGSL and HLSL behavior.

On Mac, use the upstream Rust toolchain and Xcode Metal support. Apple Silicon can build Intel using the explicit target and tested x64 Bun under Rosetta. The universal WebView companion can be shared where its deployment target matches. On Linux and Windows, build on the corresponding platform. The Windows script runs in Git Bash with Python configured. CI exercises X11, headless Weston, and software D3D capability paths. These are independent from a hardware rendering pass.

| Building for | Starting configuration |
| :--- | :--- |
| Native Mac | Use the fork’s pinned toolchain and Xcode Metal component. |
| Intel from Apple Silicon | Set `KOKO_GPUIX_TARGET=x86_64-apple-darwin`, install the upstream toolchain’s matching Rust target, and use x64 Bun under a supported Rosetta version. |
| Linux | The pinned script outputs a GNU addon for the selected architecture. Run native platform smoke separately for X11 and Wayland. |
| Windows x64 | Run Bash with `PYTHON=python` and `PYTHONUTF8=1`. The MSVC x64 addon must load beside its runtime dependencies. |

Use `NAPI_RS_NATIVE_LIBRARY_PATH` when a fixture needs an explicit addon rather than the installed package. Do not start the build on the machine reserved for a clean timing capture.

<a id="moving-to-a-new-gpuix-release"></a>

## Port to a new upstream release

Keep the prior fork heads reachable under archive tags. Rebase the Zed patch set if the upstream submodule base moves. Rebase the GPUIX series onto the new npm tag, resolve its gitlink, and update the pair in `FORK`. Run `update.sh <version>` to refresh the JS package pins, regenerate the package patches, and validate. Include both pins, the regenerated patches, and the lockfile in the release change.

The canary scripts dry-run conflicts, anchored JS patch checks, and duplicate native methods in a disposable checkout. Use `--version`, `--ref`, or `--report` to inspect a candidate. The GitHub job can build the port and run the app checks; it does not publish a fork ref.

For the 0.11.0 port, upstream took over font registration, core key event flags, and frame wake. Keep the Koko interception, cache ownership, focus, bounds, and dirty-paint behavior separate when resolving those anchors. Bounds formerly published by a filler canvas now follow host paint recording. A retained paint change still needs a dirty write or it can replay stale pixels.

## Rendering ownership

### Cache islands and sparse lists

An island stores native rendering artifacts to replay into the surrounding scene. Input, focus, overlays, bounds observers, layout requests, and late updates need the same logical owner after replay. Depend on island invalidation when a child changes geometry. Retained paint is appropriate only when it can reuse geometry and bounds. Defer overlays with the correct island context and restore mouse hitboxes when replaying nested scopes.

For long transcripts, React retains a viewport buffer plus owners required by selection, editing, focus, overlays, and animation. The sparse list carries logical `windowIndices`, semantic `sparseKeys`, and `sparseEstimates` into native code. A layout-version change invalidates stale heights. Stable measurements and logical anchors live in GPUI’s summary even when the corresponding React row unmounts. Splices update affected indices rather than rebuilding every retained row. Compare with `KOKO_SPARSE_LIST=0` to isolate sparse topology.

### Text, code, and scrolling

The native Markdown and code pathways maintain source identity, bounds, measurements, link regions, and their own document ownership. For large code, syntax can be computed across the document while only visible lines get native items. Wrap uses logical source indices so copy and selection remain accurate. Match scroll deltas and height hints when a diff or a code fence changes layout.

The desktop renders diff-fence runs by adjacent line kind through `DiffChunk` and `FencedMarkdown`, holding native fences until a streamed reply is complete. Test top-level and ordinary Markdown separately. Context menus on Markdown links receive actual URL and window placement. Link icons reserve fixed space, so favicon arrival does not move surrounding text.

The rich editor pairs the native document state with input, history, IME, clipboard, and selection. Per-run size can vary within one shaped line. Secure input needs a distinct single-line path, with visible and copied content kept consistent with its masking rules. See [the editor usage guide](../src/editor/README.md) for the application contract.

<a id="paint-only-subtree-transforms-phase-2-render9"></a>

### Motion, input, and compositing

Retained transforms map paint across a subtree without building React elements. Translation, scale, opacity, blur, clip insets, and radius can interpolate if the host keeps its geometry. A retained scope must also transform hit regions and nested overlays correctly. With `paintClip`, radius lives in screen pixels, while the insets are measured before transform. Both animation endpoints need clip values.

Display-paced redraw should leave stopped and hidden windows quiet. On macOS settled supported passive loops can run in the compositor; fallback loops may remain in the scene. Use the native frame wake callback and keep high-frequency no-result bridge calls detached off macOS. Paint-thread state must be read inside the UI-thread closure. For active and passive loops, distinguish CPU scene work from GPU time and display presentation. The [motion authoring reference](../src/motion/README.md) describes the cost of each API.

GPUI’s rounded-clip chain and content masks must agree across graphics backends. Backdrop filtering uses scratch buffers, narrow Gaussian kernels, and optional half-resolution work depending on the filter. Evaluate boundaries and rounded edges separately from sample-count changes. [The backdrop workload](../perf/backdrop/README.md) and [GPU submission workload](../perf/gpu/README.md) separate those controls.

Window inputs include native drag regions, pre-default keyboard interception, focus dimming, close decisions, clipboard, wheel phases, and gesture replay. Escape and Tab still belong to the surface that owns focus. Preserve Caps Lock semantics when replaying input. Viewer zoom receives macOS/Wayland/XInput pinch events and Windows precision touchpad Ctrl+wheel where supported.

### Window systems and embedded web content

The GPUIX home window uses Metal on Mac, D3D11 on Windows, and wgpu on Linux. Linux checks the display’s compositor and blur capabilities before opening a GPU window. Screens with no compositing support use opaque fallback. Layered material, clipping, and drag affordances should remain correct when capability changes. Windows material fallbacks depend on the target OS and actual native capabilities.

Web previews live in platform companions, not the main GPUI document. Match embedding, CSS size and scale, clip, keyboard return, pointer geometry, and window teardown. Linux packages use WPE where configured, Windows uses WebView2, and Mac uses the native WebKit host. User packages and system requirements are in the [desktop packager’s guide](../packaging/README.md).

<a id="running-the-checks-on-linux-and-windows-wp7"></a>

## Validate regressions by isolated workload

| Area | Use | What success looks like |
| :--- | :--- | :--- |
| GPUIX on a real display | Platform smoke and frame-wake checks | A rendered frame, correct focus, and correct native input and visibility changes |
| Scroll and owner changes | [Sparse list stress test](../perf/scroll2/README.md) | Stable anchors across prepend, reorder, selection, and a retained row outside the viewport |
| Layout and pointer replay | [Stationary hover test](../perf/hover/README.md) | Hit targets follow moved rows and stop correctly when occluded |
| Restoration and long history | [Startup and history checks](../perf/startup/README.md) | Matched producer rate and no accidental warm/cold mismatch |
| Cache and object release | [Native memory tests](../perf/memory/README.md) | Clearly attributed allocations and bounded ownership after close |
| Bounds under animation | [Native motion guide](../src/motion/README.md) | Visual transforms, clipping, hit regions, and focus all agree |

Use a build reservation and a bounded UI lease. Do not put benchmark activity into a real conversation. Separate screenshots from performance timing and record hardware, OS, fixture and addon IDs; a native submission timestamp is not physical display latency.

## Long-lived fixes worth checking in later edits

- Focusable children may mount before the root’s focus sync. Allocate their renderer handles before building islands and virtual rows. A private element handle and a renderer handle can otherwise diverge on a popup reopen. Clicking an input requests focus even if the native focus listener missed its first deferred event.
- Focus reveal should move only enough to show the nearest edge of a clipped row. Fully visible rows stay put. Tall partly visible rows may be good enough, and an unmeasured row needs the top-aligned fallback. A following transcript can also retain its own end sentinel.
- Linked text uses the native hitbox under the pointer. An overlay takes blocked background links out of hit testing while allowing wheel scrolling where intended. A pointer-up over a card must not activate the link below it.
- Per-tick autorelease pools keep AppKit and CoreText work outside the event pump from leaking for the process lifetime. The native window-state callback controls occlusion and key-window changes without regular polling. Idle release can drop rebuildable path, instance, backdrop, and passive allocations. Image and glyph atlases remain owned. Keep queue replacement and Bun shrinking controlled when evaluating costs.
- Full-rate frame and GPU comparisons should preserve the same input trace. Paint-only transforms, layer clipping, hue or shimmer loops, passive rings, text translation, stroke-draw, and first-frame fades each have independent regressions. The [performance index](../perf/README.md) points to those fixture families.

## Recover the original patch evidence

The [source notes at the pre-overhaul commit](https://github.com/efrizalde/koko/blob/02d1cca354ff20ef49ed8233d8b61922ab179adc/apps/gpuix/native/README.md) retain the complete per-round diagnostics, historical package ledgers, patch anchors, and original raw comparisons. Use those alongside the fork commits if you need to explain a historical number or recover a prerequisite for an old fixture. Apply the active pins and verification guidance above to current builds.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Rounded overflow and Explorer motion (round 7)</summary>

```tsx
const caps = renderer.getMotionCapabilities?.()
// caps === { rotate: true, physicalSprings: true }; rotate means SVG rotation.
<motion.svg source={icon} initial={false} animate={{ rotate: open ? 90 : 0 }}
  transition={{ type: 'spring', stiffness: 360, damping: 32, mass: .6 }} />
```

</details>

<details>
<summary>Retained subtree translation (round 8)</summary>

```tsx
<div paintTranslate={{ initial: false,
  animate: { translateX: 0, translateY: offset },
  transition: { type: 'spring', duration: .3, bounce: .05 } }}>
  {children}
</div>
```

</details>

<details>
<summary>Cached views</summary>

```tsx
<div cache style={{ width: 14, height: 14 }}>…</div>
```

</details>

<details>
<summary>Cached views</summary>

|  Scene | Loader ticks/s | Stock | Patched |
|  ---|---|---|---|
|  Home, a thread running in the sidebar | 10 | 7.6% | 4.9% |
|  Home, a thread running in the sidebar | 5 (default) | 4.3% | 2.8% |
|  That running thread open | 10 | 10.7% | 9.9% |
|  That running thread open | 5 | 6.0% | 6.0% |

</details>

<details>
<summary>Changing the native module</summary>

```sh
git clone --filter=blob:none --recurse-submodules --also-filter-submodules -b koko \
  https://github.com/efrizalde/gpuix.git ~/src/gpuix
cd ~/src/gpuix/zed && git switch koko     # the submodule checks out detached
# GPUI / Metal / WGSL / HLSL: commit in zed/. Native crate: commit in packages/native.
KOKO_GPUIX_SOURCE=~/src/gpuix apps/gpuix/native/update.sh   # build and check it unpushed
git -C ~/src/gpuix/zed push origin koko
git -C ~/src/gpuix add zed && git -C ~/src/gpuix commit -m "Bump zed"   # when zed moved
git -C ~/src/gpuix push origin koko
```

</details>

<details>
<summary>Moving to a new GPUIX release</summary>

```sh
apps/gpuix/native/update.sh 0.12.0   # new upstream release
```

</details>

<details>
<summary>Interface zoom (#292)</summary>

```ts
renderer.setUiZoom(1.25, 1125, 750)   // zoom, then the minimum content size in OS points (a smaller window grows)
renderer.getUiZoom()                  // { zoom, scale, displayWidth, displayHeight }
render(<App />, { uiZoom: 1.25, minWidth: 1125, minHeight: 750 })   // open already zoomed
```

</details>

<details>
<summary>Input keys before native actions</summary>

```tsx
<textarea interceptKeys={['up', 'down', 'enter', 'tab', 'escape']}
  onKeyDown={event => {
    if (menuHandles(event.key)) event.preventDefault()
  }} />
```

</details>

<details>
<summary>Window close decisions</summary>

```tsx
import { setWindowCloseHandler } from '@gpuix/native/host'
useEffect(() => setWindowCloseHandler(renderer, async () => {
  return await confirmThreadsStillWorking()
}), [renderer])
```

</details>

<details>
<summary>Code editor textarea (ADE-61)</summary>

```tsx
<CodeEditorInput testId="file-editor" value={initial} theme={markdownTheme}
  syntaxDocument={doc.id} syntaxRevision={doc.revision} softWrap={wrap} showLineNumbers
  revealLine={`${line}:${nonce}`} interceptKeys={[...]} onChange={...} />   // src/native/code-editor.tsx
```

</details>

<details>
<summary>Native springs and translation</summary>

```tsx
<motion.div initial={{ translateX: 0, translateY: 0 }}
  animate={{ translateX: 200, translateY: 20 }}
  transition={{ type: 'spring', duration: 0.25, bounce: 0.3 }} />
```

</details>

<details>
<summary>Embedded web view on Linux (WP10)</summary>

```sh
sudo apt-get install $(wpe/build-wpe.sh deps)    # ubuntu-22.04, the glibc floor the packages target
wpe/build-wpe.sh build/wpe                        # ~1.5 h on 4 cores; WPE_WORK, WPE_JOBS, WPE_KEEP_WORK
bun build-webview.ts                              # build/libkoko-webview.so (RUNPATH $ORIGIN/wpe/lib); also update.sh
xvfb-run -a bun webview-linux-check.ts            # the lab: rounded clip, popup over the page, input, <select>, snapshot
```

</details>

<details>
<summary>Running the checks on Linux and Windows (WP7)</summary>

```sh
cd apps/gpuix && pnpm install --frozen-lockfile && (cd ../desktop && pnpm install --frozen-lockfile)
cargo build -p koko                                    # the scratch daemon
native/update.sh                                         # or set NAPI_RS_NATIVE_LIBRARY_PATH to a built addon
xvfb-run -a -s '-screen 0 1440x900x24 -extension Composite' \
  bun scripts/run-platform-checks.ts --kokod ../../target/debug/kokod --out /tmp/gpuix-checks --checks clip,focus
bun scripts/run-platform-checks.ts --list                 # the check names
# A display nothing can grab (headless Weston): the smoke runs once without PNGs
bun scripts/run-platform-checks.ts --kokod ../../target/debug/kokod --checks frame-wake,smoke --capture none
```

</details>

<details>
<summary>Extension performance (2026-10-15)</summary>

|  Fixed full-app scene | Before CPU / footprint / GPU | After CPU / footprint / GPU |
|  ---|---|---|
|  Settled scratch thread, no loader | 3.07% / 176 MiB / 8.1 ms | 3.20% / 180 MiB / 1.3 ms |
|  Running fixture, two 5 Hz indicators, one live tool row | 8.27% / 174 MiB / 46.0 ms | 9.80% / 174 MiB / 54.3 ms |

</details>

<details>
<summary>Pointer regression verification (2026-10-15)</summary>

|  Sample | CPU | Physical footprint | Process Metal GPU time |
|  ---|---:|---:|---:|
|  Before 1 | 7.00% | 167 MiB | 81.2 ms |
|  Before 2 | 9.20% | 169 MiB | 78.3 ms |
|  After 1 | 8.73% | 171 MiB | 71.8 ms |
|  After 2 | 9.33% | 186 MiB | 76.5 ms |

</details>

<details>
<summary>Native API additions (package 1, 2026-10-15)</summary>

```ts
const native = nativeCapabilities(renderer)
native.getInputSelection(id) // { start, end, reversed, composing }
native.setInputSelection(id, start, end, reversed)
native.editInput(id, { start, end, text, expectedValue })
native.getTextSelection() // [{ elementId, sub, start, end, text }]
native.setTextSelection(id, sub, start, end)
native.registerFont(Buffer.from(fontBytes))
```

</details>

<details>
<summary>Event-driven layout (package 2)</summary>

```ts
import { onWindowResize, observeElementBounds } from '../native/layout.ts'
const stopSize = onWindowResize(renderer, ({ width, height, scaleFactor, frame }) => {})
const stopBounds = observeElementBounds(renderer, { testId: 'right-dock' }, event => {})
// target also accepts a numeric host ID or a PublicInstance { id }.
// event: { elementId: number | null, rect, clippedRect, frame }
stopBounds() // idempotent, suppresses already queued JS deliveries
```

</details>

<details>
<summary>Whole-document syntax and virtual code (package 2)</summary>

```tsx
import { createSyntaxDocument, updateSyntaxDocument, releaseSyntaxDocument,
  getSyntaxDocumentText, VirtualCode } from '../native/syntax.tsx'
const doc = await createSyntaxDocument(renderer, { text, language: 'typescript', path })
// { id: string, revision: number, lineCount: number }
const next = await updateSyntaxDocument(renderer, doc.id, {
  expectedRevision: doc.revision, text: editedText,
})
<VirtualCode document={next.id} revision={next.revision}
  startLine={64} endLine={128} showLineNumbers softWrap />
getSyntaxDocumentText(renderer, next) // exact full source for Copy all/export
releaseSyntaxDocument(renderer, next.id)
```

</details>

<details>
<summary>Package 1 validation and measurements</summary>

|  Running full-app fixture | CPU | Footprint | GPU / 15 s |
|  --- | ---: | ---: | ---: |
|  Before 1 | 7.53% | 176 MiB | 75.1 ms |
|  Before 2 | 4.67% | 174 MiB | 72.7 ms |
|  After 1 | 9.33% | 172 MiB | 75.0 ms |
|  After 2 | 6.00% | 179 MiB | 61.5 ms |

</details>

<details>
<summary>Package 1 validation and measurements</summary>

|  Virtual-list fixture | CPU | Footprint | GPU / 15 s |
|  --- | ---: | ---: | ---: |
|  Inline 1 | 16.13% | 171 MiB | 102.4 ms |
|  Inline 2 | 9.33% | 171 MiB | 71.0 ms |
|  Cached 1 | 11.73% | 170 MiB | 91.3 ms |
|  Cached 2 | 13.00% | 172 MiB | 92.8 ms |

</details>

<details>
<summary>Cached scroll requests and decorated inputs (package 3)</summary>

```ts
import { decoratedInputCapabilities, type InputDecoration } from '../native/api.ts'
const api = decoratedInputCapabilities(renderer)
api.setInputDecorations(inputId, [
  { start: 6, end: 15, id: 'computer', atomic: true,
    style: { color: '#b5d8ff', backgroundColor: '#244263', fontWeight: 600 } },
], 'Hello @Computer') // expectedValue is required: stale effects reject
api.hitTestInputDecoration(inputId, windowX, windowY) // string | null
```

</details>

<details>
<summary>Rounded input backgrounds (package 4)</summary>

```ts
style: { backgroundColor: '#28517c', borderRadius: 5, backgroundOutsetX: 4 }
```

</details>

<details>
<summary>Markdown style controls (package 5)</summary>

```tsx
<markdown source={source} theme={withMarkdownStyle(theme, {
  tableGrid: true, tablePaddingX: 7.2, tablePaddingY: 5.6,
  tableBorder: border, quoteBorder: border, quoteBackground: 'transparent',
  quoteText: muted, quotePaddingLeft: 12.8, quotePaddingY: 0,
  inlineCodePaddingX: 5.6, inlineCodePaddingY: 1.6,
  inlineCodeSizeRatio: 13 / 14, codeWrap: wrap,
})} />
```

</details>

<details>
<summary>Package 7: link controls and scene-local backdrops</summary>

```tsx
import './native/backdrop.ts' // HostProps augmentation
<anchored deferred backdrop={{blur:16,saturation:1.25,radius:16}}>
  <div style={{backgroundColor:'rgba(30,32,37,.78)'}}>…</div>
</anchored>
<markdown theme={{...theme,markdown:{...theme.markdown,
  link:{color:'#368ded',underline:'hover',weight:500}}}} source={source}/>
```

</details>

<details>
<summary>Wheel latching</summary>

```sh
bun perf/scroll8-all.ts
SCROLL8_REAL=1 SCROLL8_PR_NUMBER=109 SCROLL8_FILE_INDEX=15 bun perf/scroll8-all.ts
bun perf/scroll8-followup.ts
bun perf/scroll8-report.ts
```

</details>

<details>
<summary>Paint-only subtree transforms (Phase 2, render9)</summary>

```tsx
<div paintTransform={{
  initial: { scale: 0.85, opacity: 0.4 },          // or false (start at `animate`)
  animate: { scale: 1, opacity: 1 },               // scale, rotate (deg, clockwise), translateX/Y, opacity, blur (px)
  transition: { duration: 0.25, delay: 0, ease: [0.34, 1.36, 0.64, 1] },  // seconds; y may leave [0, 1]
  keyframes: [{ offset: 0.6, rotate: 4, scale: 1.06 }],                   // optional CSS-style stops
  origin: [0.5, 0.5],                              // fractions of the div's box
  press: { scale: 0.97, down: { duration: 0.08 }, up: { duration: 0.15 } },  // native :active
  generation: 1,
}} onMotionComplete={e => …} />
```

</details>

<details>
<summary>Translucency round 2: scratch pool, half-resolution blur, edge fades (N1–N3)</summary>

```
bun perf/backdrop/halfres-check.ts   # N2 vs exact Gaussian; sigma ≤ 8 identical
bun perf/backdrop/scratch-check.ts   # N1 footprint within 2 MiB after 1 s, release, shrink
bun native/edge-fade-check.ts        # N3 alpha ramps, nesting, insets, scroll, retained translation
```

</details>
