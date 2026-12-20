# Composer input and streaming benchmark

Headless reproduction of the desktop composer's JavaScript path, with no window, GPU,
daemon, or user data. It mounts the production `ComposerView` and `Composer` through the
installed GPUIX reconciler with a stub native renderer, seeds drafts through a scratch
`gpuix-ui.json`, then feeds native change events or transcript streaming publications.

Run from `apps/gpuix`:

```sh
bun perf/composer/bench.ts
bun perf/composer/bench.ts --scenarios chip-100k-end,stream-fresh-chat-composer
```

`NAPI_RS_NATIVE_LIBRARY_PATH` can point at a patched GPUIX addon as for the other fixture
scripts. The benchmark is deterministic and does not touch the user's Koko data.

## What it measures

- Per-keystroke JS render + commit through `flushSync`, plus GPUIX mutation batches/ops.
- `typing-*-end` and `typing-*-middle`: ordinary typing in empty, 1 KB, 20 KB and 100 KB drafts.
- `chip-20k-end` / `chip-100k-end`: typing at the end of drafts carrying an attachment token.
- `stream-*`: one `assistant_text_delta` publication per frame while the composer is mounted,
  including the exported `Composer` on an existing thread and on a fresh `newChats` thread.
- `token-text-*`: direct `tokenText` cost, including an adversarial source with 20,000
  repeated token-start characters and an absent start character.

## What it does not measure

Native input delivery, IME composition, GPUI layout/shaping/paint, GPU, daemon latency, and
native decoration serialization. A stubbed `applyBatch` measures JS reconciliation work, not
field rendering. Typing measurements on this machine are noisy when other builds run
concurrently; compare medians from repeated runs on the same load.

## Results on 2026-12-20

Two runs per version on Windows, in baseline/candidate/candidate/baseline order.
Both versions used the same harness and dependencies. The baseline was an archive
of `58c8030a`. The candidate includes the complete-token search for up to four
references. Each cell shows the two run medians in milliseconds, rounded.
The host was also compiling Rust, so small differences are inconclusive.

| Scenario | Baseline | Candidate |
| --- | ---: | ---: |
| Empty draft, per key | 0.718 / 0.808 | 0.711 / 0.612 |
| 100 KiB plain draft, per key | 0.634 / 0.911 | 0.902 / 0.587 |
| 100 KiB draft with an attachment, per key | 21.286 / 19.779 | 0.922 / 1.153 |
| Token projection, 40,000 repeated start characters | 1.551 / 1.722 | 0.023 / 0.020 |

Run the same subset with `bun perf/composer/bench.ts --scenarios typing-empty,typing-100k-end,chip-100k-end,token-text-adversarial`.
The largest difference is specific to drafts with references. Plain text had no
consistent gain. These timings exclude the native text field and display.
