# Record a reproducible desktop screenshot

Use a seeded scratch daemon with separate client storage, never your own data. See [run and capture](../README.md#develop).

```sh
cd apps/gpuix
pnpm screenshot /absolute/path/to/desktop.png --light
```

Capture after the screen's ready state, and record the operating system, appearance, window size, and whether the project shown is real or made up. When you compare two screens, drive both from the same seeded scenario. Throw away a capture if an overlay covers the thing you are testing or the layout differs between the two.

## What is here

| Path | Holds |
| :--- | :--- |
| `fixture*.ts`, `mock.settings9a.ts` | Seeded scenes for conversations, the dock, settings and more. |
| `screens/`, `screens.gpuix.ts` | Scene definitions for the capture run. |
| `kit/` | Kit gallery pieces for looking at one control's states. |
| `verify-daemon.ts`, `up.ts` | Start and check the scratch daemon a capture reads from. |
| `*.swift` | macOS helpers to find the window, crop, place side by side and measure pixel differences. |

Shot scripts for single features live in [`../scripts`](../scripts), named `*-shots.ts`, with `*-lab.tsx` entry points for motion and layout experiments.

## Older comparisons with the former app

Koko's earlier desktop used Tauri and WebKit, and a pair tool put one of its views beside the native one. That app and the pair tool are gone, so those comparisons cannot be rerun. Text rendering, baseline rounding, layer opacity and input geometry differ between the two, so read old difference images with that in mind.
