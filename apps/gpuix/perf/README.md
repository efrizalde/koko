# Measure the desktop before changing it

Pick a workload that puts pressure on the part you are editing. Keep the addon, machine, input trace, appearance, and scratch dataset fixed between runs. Make screenshots in a separate pass and keep report provenance with the result.

| Question | Fixture or evidence notes |
| :--- | :--- |
| How soon do restored windows and threads appear? | [Startup](startup/README.md), [cold launch](coldstart/README.md), [instant open](instant-load-2026-11/README.md) |
| Where does a long scroll stall? | [Transcript](transcript/README.md), [sparse list](scroll2/README.md), [cadence](cadence/README.md) |
| What makes a file or sidebar expensive? | [Explorer](explorer/README.md), [Markdown](markdown/README.md), [sidebar](sidebar/README.md) |
| What survives a close or idle period? | [Native memory](memory/README.md), [live-session logs](memlog/README.md), [autorelease investigation](ramfix/README.md) |
| How much work reaches the GPU? | [Submission](gpu/README.md), [filter](backdrop/README.md), [high-speed fling](flick/README.md) |
| Need a common comparison protocol? | [Benchmark suite](bench/README.md) and [Tauri archives](tauri/README.md) |
| Need a reproducible baseline report across desktop, mobile, and tailnet conditions? | [Performance baselines](baselines/README.md) |

## Read the October 14, 2026 baseline in context

The early comparison sampled one live Claude turn on an M-series Mac for 30 seconds. It counted physical footprint, CPU, and Metal GPU time, excluding the shared daemon. The Tauri window had run for twelve hours and sat in front. GPUIX was fresh, behind the front window, and loaded only the latest 120 entries, so the two footprints are workload-specific and occlusion can reduce GPUIX’s submitted frames. Small CPU changes around three percentage points fall within the run’s uncertainty.

The key finding was recurring layout cost. A timer that updated the loading glyph could rebuild a window even when little changed. Virtualizing the sidebar, dropping an unmounted panel, and sharing the loader clock reduced that load. The 5 Hz numbers are a historical control. To validate today’s motion, use the display-paced and passive-loop workloads linked above.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>GPUIX vs Tauri resource use (2026-10-14)</summary>

|  | Tauri (main + WebContent + GPU + Networking) | GPUIX (one `bun` process) |
|  ---|---|---|
|  Memory | 750 MiB (WebContent 633) | 176 MiB |
|  CPU | 32.0% | 17.3% |
|  GPU time | 784 ms / 30 s (2.6%) | 146 ms / 30 s (0.5%) |

</details>

<details>
<summary>What drives GPUIX CPU</summary>

|  Change | CPU with a loader running |
|  ---|---|
|  Sidebar as a plain scroll container, two independent JS loaders | 28% (home) / 36% (thread) |
|  Sidebar on `<virtual-list>`, panel unmounted when collapsed | 11% (home) |
|  + one shared 200 ms loader clock (`MatrixLoader.tsx`) | 17% (thread) |

</details>

<details>
<summary>Animation cost (2026-10-14, later)</summary>

|  Setup | CPU |
|  ---|---|
|  Empty window, loader ticking 10×/s (`scripts/frame-baseline.tsx`) | 4.6% |
|  Empty window, loader ticking 60×/s | 16.9% |
|  Full app, loader 10×/s | 20.7% (without sidebar 13.1%, without main 14.1%) |
|  Full app, loader 5×/s (default) | 12.7% |
|  Full app, minimized (loops paused by `native/visibility.ts`) | 2.5% |
|  Full app, nothing animating | 2.3% |

</details>
