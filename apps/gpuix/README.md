# The desktop workbench

Koko Desktop opens agent activity, project files, reviews, and approvals in a native window on macOS, Windows, or Linux. For a packaged build, pick a file from the [installation table](../../README.md#install-for-your-platform).

![Windows onboarding showing the parallel-work headline and the Get started button](../../assets/readme/desktop-windows.png)

On first launch, **Get started** sets up this host. Choose **Connect to another machine** if your daemon already runs elsewhere. The [desktop product flow](../../GUIDE.md) explains what to do when the first thread is ready.

## What is in the window

![A finished turn in a demo project, with two other agents still working in the sidebar](../../assets/readme/desktop-thread.webp)

| Area | What you do there |
| :--- | :--- |
| Sidebar and rail | Switch Spaces and projects, reorder Pals in a 4-column grid, and see which threads are working, waiting or done. |
| Pals and groups | Open persistent Pal chats, multi-Pal group chats, and the 4-tab Pal details sidebar (`Work`, `Safety`, `Mind`, `Device`). |
| Conversation | Send, queue and steer, answer approvals and questions, go back to an earlier turn. |
| Side dock | Changes, review, pull requests, files, notes, tasks, artifacts, browser and terminal, beside the chat. |
| Home, Tasks, Notes, Schedules, Pull requests | Full pages for work that spans threads. |
| Settings | Agents and accounts, permissions, appearance, machines, storage and updates. |

![The Changes panel beside a conversation, showing an uncommitted diff with stage and discard controls](../../assets/readme/desktop-changes.webp)

The [field guide](../../GUIDE.md) walks through each of these.

## Where the code lives

| Folder in `src/` | Owns |
| :--- | :--- |
| `composer/`, `transcript/`, `requests/` | Writing, reading and answering a turn. The [request cards](src/requests/README.md) have their own notes. |
| `pals/` | Pals sidebar grid, drag-and-drop ordering, Pal and group chats, the 4-tab detail pane, channels, learning, and packages. |
| `dock/`, `environment/`, `preview/` | The panels beside a chat. |
| `notes/`, `tasks/`, `schedules/`, `pulls/` | Their pages. See the [notes reference](src/notes/README.md). |
| `kit/`, `motion/`, `editor/` | Shared [controls](src/kit/README.md), [animation](src/motion/README.md) and the [code editor](src/editor/README.md). |
| `onboarding/`, `settings/`, `shell/` | [First run](src/onboarding/README.md), preferences and the app frame. |
| `native/`, `platform/` | Operating system bridges. |

## Who draws the window and owns the session

[GPUIX](https://gpuix.dev) renders the React app through GPUI. The backends are Metal on macOS, Direct3D 11 on Windows, and Vulkan on Linux. The daemon handles agent state. The app shares wire transport, transcript projection, and tool summaries with `packages/koko-client`. Theme variables come from `buildThemeCssVariables`, and the `@/` imports refer to logic under `src/shared`.

Projects, the conversation rail, Home, Tasks, Notes, Pull requests, and the command palette respect the active Space. When more than one Space exists, use the rail tiles or Ctrl+1 through Ctrl+8, with Ctrl+9 for the last Space. The keyboard shortcut is inactive in terminals and macOS may reserve it for Mission Control. Run the scratch `src/spaces/verify.ts` entry point after changing that grouping.

<a id="develop"></a>

## Run and capture without using live conversations

From `apps/gpuix`, install locked dependencies and use the pinned native addon as documented in [the native reference](native/README.md). `pnpm dev` reloads a native window on save. On macOS it may appear as bun in the Dock, and Cmd+Q closes it.

```sh
pnpm install --frozen-lockfile
KOKO_DATA_DIR=/path/to/scratch-daemon KOKO_CLIENT_CONFIG_DIR=/path/to/scratch-client pnpm dev
pnpm screenshot /absolute/path/to/desktop.png --light
bun scripts/interact.ts /absolute/path/to/evidence
```

Export the scratch daemon and client settings for capture commands too. By default the app connects to `~/.koko`, where sends, approvals, archives, and pins change real state. An explicit `KOKO_URL` and `KOKO_TOKEN` select an externally managed daemon. Never publish private project names or tokens in captures.

| Development override | Effect |
| :--- | :--- |
| `KOKO_APPEARANCE`, `KOKO_REDUCED_MOTION`, `KOKO_OPAQUE` | Fix the mode, disable spatial motion, or force an opaque launch. |
| `KOKO_GPUIX_THREAD` | Open a specified thread by title or ID. |
| `KOKO_WINDOW_MATERIAL` | Choose solid, whole-window, or sidebar-only material. |
| `KOKO_WINDOW_OPACITY`, `KOKO_WINDOW_CONTENT_OPACITY` | Pin frame/sidebar and content coats from 0–100. |
| `KOKO_WINDOW_SURFACE_OPACITY` | Pin composer/menu/card tint from 0–100. |
| `KOKO_GLASS_FROST`, `KOKO_WINDOW_BLUR` | Select frost classes and a 1–64 or automatic blur. |
| `KOKO_WINDOW_BLUR_FAIL` | Exercise the unavailable-blur fallback. |
| `KOKO_TRANSLUCENCY_SINGLE_FILL` | Compare reduced overdraw in Solid and Sidebar modes. |

The development material pins apply to both themes without writing preferences. Sidebar, content and surface opacity each span 0–100%. At 0% the app tint disappears. On Windows 11, choose Clear to remove the system blur and tint as well. Each theme remembers its own backdrop and text and icon contrast. At 100% content opacity, Sidebar only keeps the content and its controls solid.

For output files, use the [packager](packaging/README.md). For synthetic states and timing, see the [visual tools](visual/README.md) and [performance index](perf/README.md).
