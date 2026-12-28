# Where project notes live on desktop

The Notes page uses the shared title-bar tab strip: one pinned Notes gallery tab followed by open note tabs. Leaving the page unmounts its current view, while the overlay host opens quick capture or the conversation’s save picker on demand. Cmd+Shift+N opens capture and Cmd+N has its Notes-specific action. On Notes, Cmd+1 shows the gallery, Cmd+2 to Cmd+9 jump to open note tabs, Ctrl+Tab cycles, Cmd+W closes the active note tab, and Cmd+Shift+T reopens the last closed tab. The gallery uses the shared desktop model and a conservative line merge. Cards start at 248 px with 20 px gaps, and the reading column is about 640 px.

## Write, link, and save

The [formatted editor](../editor/README.md) is shared by page notes, the dock, task descriptions, and quick capture. It provides images, slash items, a link bubble, live task references, and a checklist-to-task action. The document outline uses the editor’s heading positions. An ignored or inaccessible asset should not resolve against the wrong machine.

The save-to-note picker quotes the selected reply and appends its conversation link. It supplies an expected revision and retains both the draft and picker on a conflict. Title and body edits save after 500 ms and flush on blur, hiding, and unmount. A lossless Markdown round trip keeps unchanged blocks intact.

The session serializes writes so new input stays attached to the next save while a previous one is in flight. A conflict merges compatible line edits and offers a choice where they overlap. Network retries apply only while a mounted session still has changes and back off between one and fifteen seconds. After a failed save the draft remains recoverable. Deleted notes stay read-only until restored.

Per-environment state uses `koko.notes.display` for list preferences, `koko.notes.quick` for the quick input, `koko.notes.tabs` for open note tabs and the active selection (migrating legacy `koko.notes.lastOpenId` on first read), and `koko.notes.draft:env:note:<id>` for unsaved changes. Check the environment switch before assuming a draft disappeared.

## Compare native measurements in their original context

The October 15 capture used a 1280 × 820 background window on an Apple M1, macOS 27.0, Bun 1.4.0, and the patched GPUIX 0.10.0 addon. It sampled the app for 15 seconds per workload, with the daemon excluded. The active typing case delivered 70 keys. Automation round-trip timings were 13.34 ms p50, 21.86 ms p95, and 25.21 ms maximum, including locator/IPC work. Video capture allocation and occlusion affect footprint and GPU time. The figures do not compare hardware latency or energy with another desktop.

Verify quick capture and navigation, editing and save conflicts, note ordering, links, image ownership, anchored scrolling, and desktop-theme parity. Keep native memory tests separate from timing, and report measured allocations and ownership at close/reopen rather than relying on an idle screenshot.

## Commands and examples

Open a block for the commands and code behind this page. Timings apply only to the revision they name.

<details>
<summary>Native Notes</summary>

```ts
import { openSaveToNote } from '../notes/store.ts'
openSaveToNote({ text, threadTitle, threadId })
```

</details>

<details>
<summary>Verification</summary>

```sh
pnpm typecheck
KOKO_DATA_DIR=/Users/mymac/projects/ade-gpuix-scratch/data bun src/notes/session.verify.ts
bun src/notes/verify.ts
```

</details>

<details>
<summary>Verification</summary>

|  Workload | CPU | Physical footprint | Metal GPU time |
|  --- | ---: | ---: | ---: |
|  Gallery idle | 2.67% | 280 MiB | 3.3 ms |
|  Document idle | 2.40% | 298 MiB | 1.0 ms |
|  Active block, 70 single keys over 15 s | 10.73% | 298 MiB | 0.0 ms |

</details>

<details>
<summary>Fresh memory follow-up</summary>

|  Scene | Run 1 footprint / CPU / GPU ms | Run 2 footprint / CPU / GPU ms |
|  --- | --- | --- |
|  Fresh Home, Notes never opened | 176 MiB / 2.53% / 0.8 | 163 MiB / 3.00% / 0.6 |
|  Gallery | 180 MiB / 3.20% / 0.0 | 174 MiB / 1.93% / 0.0 |
|  Document, five native blocks | 186 MiB / 2.80% / 0.0 | 200 MiB / 2.73% / 4.7 |
|  Back Home, Notes unmounted | 189 MiB / 2.53% / 0.5 | 195 MiB / 2.33% / 0.0 |

</details>
