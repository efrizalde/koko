# Desktop work history benchmarks

Run from `apps/gpuix` with the installed dependencies. The Windows fixture needs the patched GPUIX addon. Both scripts use synthetic data in temporary directories.

```sh
bun scripts/bench-chat.ts --samples 7 --warmup 2 --json perf/chat-bench-current.json
bun scripts/bench-chat-native.ts --json perf/chat-native-current.json
```

For a comparison, repeat each command with `--root <baseline-apps-gpuix>` and a different JSON output path. Keep the same machine, addon, fixtures and dependencies. The snapshot needs the original `src`, package manifest, TypeScript configuration and installed modules under `apps/gpuix`, plus `packages/koko-client` in the same relative location.

## Windows results on 2026-12-16

The control used a local source snapshot from before these changes on branch `desktop/chat-scrollbar-idle` at `bf5a51ce`. Both snapshots included existing uncommitted desktop changes. Bun 1.4.4 ran the production React reconciler with reduced motion. The JavaScript fixture stubs native layout. Node counts cover the initial mounted tree before native measurement or scrolling. Times are medians of seven warmed samples in milliseconds.

| Saved work | Expand before | Expand after | Update before | Update after | Initial nodes before → after |
| --- | ---: | ---: | ---: | ---: | ---: |
| 5 commands, 1 open | 3.00 | 3.91 | 3.64 | 2.93 | 185 → 185 |
| 100 commands | 29.01 | 6.42 | 14.00 | 2.79 | 1,494 → 385 |
| 250 commands, 25 open | 63.14 | 11.99 | 28.74 | 3.59 | 4,119 → 820 |
| 250 commands, all open | 87.94 | 12.27 | 32.14 | 3.77 | 8,844 → 820 |
| 50 groups of 5, 1 open per group | 60.54 | 7.80 | 17.19 | 3.49 | 5,624 → 549 |
| 1,000 commands | 131.72 | 17.85 | 63.18 | 6.32 | 14,094 → 475 |
| 100 edits, 10 open | 16.98 | 6.36 | 9.15 | 2.28 | 2,404 → 735 |

The update replaces one tool result through app state. The script also isolates recreated row context and exercises transcript window movement across 80 turns. The 1,000-command run still exceeds the 16 ms expansion and 4 ms update goals. Small-group opening varied across repetitions.

## Native Windows fixture

The 1280 × 820 background window renders the 50-group case above. A loopback controller clicks the disclosure and polls for the first command marker. Time includes automation and polling overhead. These samples use reduced motion and exclude daemon requests.

| Metric | Control, two runs | Updated, three runs |
| --- | ---: | ---: |
| First click to painted marker | 3,429–3,526 ms | 248–281 ms |
| Reopen to painted marker | 3,164–3,209 ms | 62–116 ms |
| Automation tree nodes after expansion | 5,625 | 766 |
| Automation tree nodes after scrolling | 5,625–5,628 | 1,657 |

Check `scroll.anchors` before comparing wheel timings. One control run recorded no movement. The moving control took 2.92 seconds for 40 wheel events. Updated runs took 1.15–1.21 seconds for the same 2,400 px displacement. Peak recorded scroll layout rose from 5 ms to 48–59 ms when new pages mounted. Estimated page heights can change as previously unseen terminals and diffs are measured.

Automation tree counts approximate mounted content. Frame intervals come from renderer logs and do not measure display FPS. The fixture does not establish end-to-end typing latency, GPU use, or total application memory savings.

## Tool groups and individual previews

Run `bun scripts/bench-chat-native.ts --inner terminal` from `apps/gpuix` for a narrow window with 32 lines of command output. The other cases are `--inner command`, `--inner edit` and `--inner read`. These cases default to normal motion. Each cycle opens the group, opens and closes its first preview, then closes the group. The next header's position relative to the first tracks layout changes even when scrolling shifts both headers. The last changed sample excludes the 150 ms confirmation interval.

With the Koko 0.2.5 Windows renderer and app fonts, median terminal preview layout times across six cycles were 773 ms to open and 404 ms to close on the earlier local control. The branch based on 3bea4435 measured 24 ms and 17 ms. The fixtures use local synthetic output and exclude daemon reads.

## Cost of one arriving tool call

Run `bun perf/chat/append-call.tsx` from `apps/gpuix`. It opens a 30-call run, appends one call 400 times and prints the rows re-rendered per append with the React commit time. Native layout and paint are stubbed.

For a baseline, export a clean copy (`git archive <commit> apps/gpuix packages scripts | tar -x -C <dir>`), link `apps/gpuix/node_modules` into it, and pass `--root <dir>/apps/gpuix`.

On Windows with Bun 1.4.5, rows per append went from 31 to 2 across five paired runs. Median commit times of 1.1 to 2.6 ms overlapped between the two, so treat this as less render work and not a measured speedup.
