# Test the pointer when the rows move underneath it

The native client uses synthetic data on scratch port 4342 and runs in the background. The controller scrolls and moves the native pointer without posting global pointer events. The AppKit harness can supply click counts for double-click tests and drive a real window resize with the pointer left in place.

Use a hidden test display and the shared UI and build reservations. Test wheel motion, pointer retention, press and selection, and resize-triggered reflow. Check the same surfaces in both themes and motion configurations. The candidate should repair stale hover without a persistent idle frame source. If comparing a baseline addon, keep dataset, window geometry, and lease conditions fixed.

Headless WebKit checks cover the frontend cases that have such a harness. They do not imply a visible Tauri window was launched.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Stationary hover and selection audit</summary>

```sh
# Full native updater under exclusive build markers and bounded UI batches.
python3 perf/hover/build.py

# Cached virtual rows, layout reflow, retained transforms, opt-in text bodies,
# and zero idle frames. An older addon can be supplied with --baseline.
GPUIX_BACKGROUND=1 \
KOKO_DATA_DIR=/Users/mymac/projects/ade-gpuix-scratch/hr5-hover-lab \
KOKO_CLIENT_CONFIG_DIR=/Users/mymac/projects/ade-gpuix-scratch/hr5-hover-lab-client \
bun native/ui-lease.ts hr5-hover-lab bun native/hover-check.ts

# Nineteen real-app surfaces, both themes and motion modes, followed by the
# actual desktop frontend in headless WebKit. No Tauri window is launched.
GPUIX_BACKGROUND=1 \
VISUAL_SCRATCH=/Users/mymac/projects/ade-gpuix-scratch/hr5-hover-audit \
VISUAL_DAEMON_PORT=4342 bun perf/hover/suite.ts

# Existing task board/list and project drag checks on the old/current addon.
GPUIX_BACKGROUND=1 \
VISUAL_SCRATCH=/Users/mymac/projects/ade-gpuix-scratch/hr5-hover-drag \
VISUAL_DAEMON_PORT=4342 bun perf/hover/drag.ts

# Run the same invocation with the baseline addon before rebuilding, then the
# candidate after all audit helpers have stopped. Keep the dataset identical.
GPUIX_BACKGROUND=1 \
KOKO_DATA_DIR=/Users/mymac/projects/ade-gpuix-scratch/hr5-hover-bench \
KOKO_CLIENT_CONFIG_DIR=/Users/mymac/projects/ade-gpuix-scratch/hr5-hover-bench/client \
KOKO_BENCH_PORT=4342 KOKO_INPUT_FRAME_DRAW=1 \
KOKO_BENCH_EVIDENCE=/Users/mymac/projects/ade/previews/gpuix/handson-r5/hover/bench \
bun perf/hover/quiet.ts bun perf/bench/run.ts sidebar-scroll thread-fling idle-home \
  --runs 2 --label hr5-hover-after --keep-data
```

</details>
