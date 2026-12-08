# Distinguish autorelease growth from allocator retention

The October 21, 2026 investigation started with an installed 0.10.1 app at 339 MiB footprint and a 410 MiB peak after 13.75 hours. The heap showed roughly 172,000 autoreleased arrays, 59,000 strings, and 877 autorelease pages. The continuous growth led to AppKit and CoreText work made from Bun’s main thread outside the existing event-pump pool.

The fix adds pool boundaries around native work, including the UI tick and autoreleasing system query paths. Validate with object population over elapsed idle time. A flat population after the change is evidence about the leak even if total physical footprint takes longer to settle.

Separately, open and close content while watching object counts and allocator categories. Some memory remains resident after the logical objects disappear. Test the closed and reopened states with the same dataset so an allocator reuse effect does not get mistaken for a new live owner.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>The leak</summary>

|  Source | Rate | Fix |
|  ---|---|---|
|  `native/visibility.ts`: `[NSApp windows]` every 400 ms while a loop/state listener exists | 2.5 arrays/s | read on AppKit window-state events only, inside `withPool` |
|  `shell/window.ts` `readPlatformState`: `[NSApp windows]` + `stringWithSavedFrame` every 900 ms | 1.1 arrays/s + 1.1 strings/s | same |
|  napi calls during React commits outside `pump_events` (CoreText variable-font instances: `SFNS.ttf#postscript-name=…;var:Weight=650`) | per new font instance | per-tick pool in `tick()` (native) |

</details>

<details>
<summary>The leak</summary>

|  | NSMutableArray / min | CFString / min | pool pages / min | footprint |
|  ---|---:|---:|---:|---|
|  before (10 min) | +65.4 | +64.8 | +0.6 | 213 → 220 MiB |
|  after (12 min) | 0 | −0.5 | 0 | 207 → 212 MiB |

</details>

<details>
<summary>The leak</summary>

|  | hidden after minimize | visible after restore | frames / 2 s visible, minimized, restored | background release |
|  ---|---:|---:|---|---|
|  before (400 ms poll) | 636 / 610 ms | 611 / 536 ms | 120, 0, 120 | — |
|  after (AppKit events) | 654 / 637 ms | 542 / 540 ms | 120, 0, 120 | 60.1 s after launch |

</details>

<details>
<summary>Running</summary>

```sh
export KOKO_DATA_DIR=/Users/mymac/projects/ade-gpuix-scratch/motion-ramfix KOKO_BENCH_PORT=4386
export KOKO_CLIENT_CONFIG_DIR=$KOKO_DATA_DIR/client KOKO_GPUIX_RESOURCES= KOKOD= KOKO_URL= KOKO_TOKEN=
bun perf/ramfix/idle-leak.ts after 12            # heap class counts while idle
KOKO_RAMFIX_RELEASE=1 bun perf/ramfix/retained.ts after   # workload, release, idle, reopen
KOKO_RAMFIX_ADDON=/path/to/old.node bun perf/ramfix/retained.ts before
bun perf/ramfix/visibility-check.ts               # minimize/restore: events, compaction, release, frames
bun perf/ramfix/font-strings.ts                   # CFString growth with KOKO_TICK_POOL=0
python3 perf/ramfix/summarize.py before-1,before-2 after-1,after-2
```

</details>
