# How the desktop hands off from welcome to work

A new empty environment moves from a welcome screen through agents, projects, and preferences. The [first screen on Windows](../../../../assets/readme/desktop-windows.png) shows the user-facing copy. The [quick start](../../../../README.md#start-a-session) begins after this handoff.

## Replay the welcome safely

Run the app against a scratch daemon and client config. `KOKO_ONBOARDING=1` forces a welcome pass. Add `KOKO_ONBOARDING_SCENE=agents`, `projects`, or `prefs` to start later. In a normal launch, the app waits for lists, then shows the flow only if the environment has no data and lacks the `koko.onboarding.completed` marker in `gpuix-ui.json`. Completing or skipping writes the marker. An environment that already has projects or threads receives it immediately so deleting rows later cannot replay the welcome.

```mermaid
flowchart LR
    Start["Welcome"] --> Providers["Agent choices"]
    Providers --> Import["Project discovery and import"]
    Import --> Prefs["Appearance and defaults"]
    Prefs --> Ready["Wait for the native shell"]
    Ready --> Work["Show the regular desktop"]
```

| Concern | Code to start in |
| :--- | :--- |
| Pure first-run rules and options | `model.ts` and its tests |
| Transitions, repeat clicks, and persistence | `flow.ts`, `once.ts`, and `lifecycle.ts` |
| First frame | `Welcome.tsx`, `Grid.tsx`, `Hero.tsx`, and `Cta.tsx` |
| Provider status and setup | `AgentsScene.tsx`, its store and popovers, and `TerminalSheet.tsx` |
| Project discovery | `ProjectsScene.tsx`, `projectsStore.ts`, and the scan/import methods |
| Theme and permissions | `PreferencesScene.tsx` with the appearance, window material, and permission controls |
| Shell coordination and skipped imports | `Handoff.tsx`, `SkippedDialog.tsx`, and `announce.ts` |

Scenes unmount as you move through them. Stores hold data that must survive that transition. A new environment resets its own flow and unfinished scanning. The heading takes focus on entry and the live region announces meaningful status changes rather than animation ticks. The shell mounts behind the final scene and the overlay waits until its first settled frame before fading. Home, Draft, and the sidebar retain their normal entry points.

For performance, measure time spent per draw, not the gaps between timestamps that include idle periods. The original target was below 16.7 ms per draw on the reference M-series Mac, with roughly 8 ms preferred for high-refresh screens. Confirm reduced-motion and focus paths in addition to the normal animation.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Opening it again</summary>

```sh
KOKO_ONBOARDING=1 pnpm dev                       # open it on an existing data directory (once per run)
KOKO_ONBOARDING_SCENE=agents|projects|prefs ...  # start on a later scene (development, screenshots)
```

</details>

<details>
<summary>Frame cost</summary>

```sh
bun scripts/onboarding-perf.ts <label> [--theme light] [--runs 2] [--islands]   # every moment: draws, mean/p95/max render ms, layout calls
BENCH_SCENE=projects bun scripts/onboarding-perf.ts <label>                      # mode switches and Select all only
BENCH_SCENE=prefs bun scripts/onboarding-perf.ts <label>                         # slider drags
bun scripts/onboarding-orange-check.ts [--rendered] [--theme light]              # the permission list stays free of orange
bun scripts/onboarding-present-dump.ts <label> [--strips <dir>]                   # what each step change presented, scanned for flashes
```

</details>
