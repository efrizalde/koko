# What the retired desktop taught us about performance

This is a historical record of the React/WebKit desktop. Start with [GPUIX benchmarks](../README.md) for work on the current app. Old timings are evidence for their original build, hardware, and workload. An old WebKit command can require the corresponding source revision.

## Keep the questions that still apply

- For long conversations, distinguish daemon projection and transport from frontend parsing, rendering, list ownership, and retained tool results. Record cold open, loaded history, and scroll behavior separately.
- For hidden or inactive windows, look for background updates, active animation clocks, and attached terminal views. Reopening can exercise different allocation and parsing costs from leaving a view mounted.
- For visual polish, keep window materials, renderer, theme, scroll trace, and resident images consistent. Test inline links, thumbnails, overlays, menus, and the editor before trading away fidelity for a lower number.
- For network comparisons, record the connection path and dataset. A local daemon, remote link, and relay can produce different request timing without changing the transcript presentation.
- For usage and memory diagnostics, compare more than one repetition and measure actual process categories. WebKit content, GPU, networking, native host, and daemon peaks belong to different processes.

## Find the retained data

The [September 17 memory review](memory-review-2026-09-17/README.md) keeps environment information, native measurements, folding profiles, and terminal bundle hashes. Older reports that were named in this directory covered daily footprint, real sessions and single-window residency, hidden windows, streamed turns, inline tool retention, thumbnail decode, heavy transcripts, visible diffs, notes and activity, and transparent materials. Several report files were external to the checkout.

The [original historical index](https://github.com/efrizalde/koko/blob/02d1cca354ff20ef49ed8233d8b61922ab179adc/apps/gpuix/perf/tauri/README.md) carries the report filenames and the detailed case-by-case regression history. Keep a comparison linked to that revision when discussing the removed frontend.

## Reproduce only against the matching revision

The archived matrix-loader fixture isolated animation overhead as a thread was running. Compare the animated and idle states with the same content and stop the disposable daemon after collecting the run. Record whether the old capture was WebKit, a real desktop window, or a headless state. The [current animation guide](../../src/motion/README.md) describes the GPUIX controls used today.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Findings to preserve</summary>

|  Area | Regression we measured | Fix to retain |
|  --- | --- | --- |
|  Running indicators | Animating dot background colors repainted continuously; invisible indicators kept running. | Opacity animation with matching painted colors; one shared visibility observer; pause hidden/offscreen/inactive loops without resetting phase. |
|  Streaming history | New turn groups and Markdown component types invalidated settled messages, code controls, and highlighted DOM. | Stable identities, memoized rows, stable component types, retained highlighted markup, and subscriptions scoped to the affected state. |
|  Closed and expanded work | Closed details stayed mounted; large histories and expanded tool groups created tens of thousands of DOM nodes. | Unmount closed content after exit; virtualize large history, work groups, and agent activity while retaining small lists in normal flow. |
|  Rendered-history memory | Fast scrolling reached gigabyte-scale WebKit graphics allocations with a small mounted DOM. | Paint boundaries on large outer virtual rows, with room for gutter controls and focus rings; measure native footprint as well as DOM counts. |
|  Scroll tile accumulation | Any content painted by the scroller's tiled layer (or another tiled layer) made WebKit allocate 4 MiB tiles ahead of fast scrolling and release them one cohort per second; dense work reached 140 tiles. | Every painted row is a small `chat-paint-host` layer (virtual rows, messages, headers, work lists, answers); scrollers and large containers paint nothing. Icons promote only while swapping. |
|  Earlier-history paging | A retry at the top could reuse old scroll intent and download every remaining page. | Consume intent per request; require further reading input before another automatic page, while preserving the anchor. |
|  Markdown and code | Full parsing and highlighting competed with input and scrolling on the renderer thread; serialized equality signatures duplicated retained trees. | Separate module workers, incremental tail parsing, exact structural comparison, bounded queues/caches, cancellation, and source-size limits. Retain prior formatting during updates and readable text on failure. |
|  Diagrams | DOM-based diagram engines and image URLs can outlive visible content. | Load Mermaid only for settled diagrams, bound queued work/cache/output, release its rendering document at idle, and revoke replaced/unmounted image URLs. |
|  Thumbnail decode | Composer and user-attachment chips displayed full-resolution `blob:` / `data:` sources in a 64px box. | Fit thumbnail rasters to 128px (2×) without changing the dialog original. Tiny data URLs keep src identity. |
|  Stream scheduling | Frame-driven reveal and repeated highlighting did more React work than presentation needed. | Reuse the existing reveal cadence and size-aware highlighting interval; allow in-progress prefixes to finish; catch up exactly at completion. |
|  Message navigation | Mutation handlers rebuilt historical previews and scrolling scanned every message rectangle. | Data-driven rail entries, bounded cached previews, virtual ticks, and geometry reads coalesced to a frame and limited to visible content. |
|  Glass surfaces | An opaque wrapper concealed translucent content; stacked tints and duplicate blur layers added cost or muddy color. | Check the entire surface hierarchy; use shared role tokens, one blur layer per floating surface, and all opaque/accessibility fallbacks. |
|  Hidden environment windows | A second WebContent process kept a full transcript DOM/heap while occluded or minimized. Unfocused but visible windows must not drop that state. | Compact reconstructible transcript state only when occluded/minimized/page-hidden; restore reading position, drafts, attachments, queued prompts, approvals/questions, and terminal ownership. Verify two-window `vmmap` on macOS. |
|  Visible-thread turn diffs | Completed turns auto-loaded `threads.diff` summaries that retention never evicted while the thread stayed open. | Keep 16 newest per-turn diffs per visible thread plus the whole-thread `:all` card; reconstruct on remount. Native A/B: `KOKO_PERF_LIVE_UNBOUND_TURN_DIFFS=1`. |
|  Native integration | A worker dependency selected a DOM-only browser entry; a fallback made the screen look functional while formatting was broken. | Verify the production bundle, worker execution, actual formatted output, and CSP in native WebKit. A browser dev preview alone is insufficient. |
|  Oversized open tool results | A visible open `ToolResult` `<pre className="max-h-72 overflow-auto">` mounted the full string with no row virtualization. | Virtualize offscreen lines in that scroller; keep on-screen text and clipboard copy exact. No paint hosts on the result scroller. |
|  Idle shell layers | An always-mounted opacity-0 drag preview with `backdrop-filter`, a permanent sidebar `will-change`, and a whole-pane blur entry kept pane-sized layers or boot spikes with ~1,000 DOM nodes. | Mount drag previews only during a drag; no persistent `will-change` or forwards fill on entry animations; do not blur a pane whose children already animate. `real-session` asserts the idle thread view. |
|  Follow-the-end correction a frame late | A command row appearing above a visual (or any content) while following the end painted that content 34 px displaced for one frame, then snapped back (12 shifts in 6 s). | `MessageScroller` pins the end inside the ResizeObserver callback (after layout, before paint) when following with instant scrolling; the deferred pass still settles virtual measurements. Sampling must read the previous frame's painted state, as `visuals-bounce` does. |
|  Launch motion | Sidebar, home-screen and connecting-spinner animations running during the first connected paint compounded into a ~60 MiB boot peak. | Surfaces first mounted during launch appear settled (`lib/launch.ts`, read once at mount); delay connecting spinners 400 ms. Later navigation keeps its motion. |

</details>

<details>
<summary>Matrix loader regression fixture</summary>

```sh
top -l 5 -s 2 -pid <webcontent-pid> -pid <gpu-pid> -pid <safari-pid> -stats pid,command,cpu,time
```

</details>

<details>
<summary>Recorded result</summary>

|  Mode | WebContent CPU | GPU-process CPU | Safari CPU | Combined |
|  --- | ---: | ---: | ---: | ---: |
|  Background-color baseline | 9.00% | 18.53% | 6.25% | 33.78% |
|  Opacity + visibility handling | 3.70% | 0.20% | 2.58% | 6.48% |
|  Baseline repeated | 9.03% | 18.63% | 6.33% | 33.98% |

</details>
