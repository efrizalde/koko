# Koko on your phone

Your agents keep working on your computer. Your phone is where you answer them: approve a command, reply to a question, read a diff, queue the next job, and get on with your day.

The app is built with Expo SDK 58 and React Native, for Android and iOS. It is a client of your own computer. There is no Koko server in between and no Koko account.

<p align="center">
  <img src="../../assets/readme/mobile/activity.webp" alt="Home on a phone: suggested replies, a command waiting for approval and a running thread" width="240">
  <img src="../../assets/readme/mobile/chat.webp" alt="A conversation with Codex, with the agent count, the queued message and the reply box" width="240">
  <img src="../../assets/readme/mobile/workspace.webp" alt="Thread details: changes, files, terminal, agents, queue, notes, preview and hand off" width="240">
</p>

<p align="center"><sub>Every picture on this page uses a demo computer and a demo project.</sub></p>

**Jump to:** [Get the app](#run) · [Pair it](#pair-with-a-machine) · [Home](#home) · [Pals](#pals) · [Inside a thread](#workflows) · [Start something](#start) · [Notes and tasks](#notes) · [Several computers](#machines) · [Settings](#settings) · [Privacy on the device](#privacy) · [Develop](#develop) · [Release](#eas)

<a id="run"></a>

## Get the app

| Your phone | How |
| :--- | :--- |
| Android | Download the APK from [GitHub Releases](https://github.com/efrizalde/koko/releases/latest), allow your browser to install it, then pair. |
| iPhone and iPad | Build it yourself on a Mac with Xcode. It is not in the App Store. A physical device also needs Apple signing and has to be registered. |

The app does not replace the desktop app or the daemon. You need [Koko on a computer](../../README.md) first.

<a id="pair-with-a-machine"></a>

## Pair it with your computer

<p align="center">
  <img src="../../assets/readme/mobile/welcome.webp" alt="First launch, with a Connect your computer button" width="220">
  <img src="../../assets/readme/mobile/pair.webp" alt="Connect a computer: scan a QR code or enter the code by hand" width="220">
</p>

1. On the computer, open Koko's environment menu and create a pairing invitation.
2. On the phone, tap **Connect your computer**. Scan the QR code, or enter the address and the six digits. A complete `koko://pair` link works too.
3. Open Threads and pick a conversation from that computer.

An invitation is single use and expires. Make a new one on the computer if it does.

**Make sure the phone can reach the computer.** The computer has to be awake. On a real device use an address on your own network or your tailnet, since `127.0.0.1` on a phone means the phone itself. Prefer HTTPS. A private plain HTTP route has to be allowed on purpose. Do not expose the daemon to the public internet. [Network routes](../../NETWORK.md) explains the choices.

**What a paired phone may do.** The default Agent role follows and answers threads and uses the agent's tools. Operator and Admin unlock more, including terminals and account settings, and need your explicit consent. The daemon checks every request, so the role is enforced on the computer and not only in the app.

<a id="home"></a>

## Home: what needs you, first

Home is a feed of activity cards. Each thread that wants something shows the buttons for it, so you can often act without opening it.

<p align="center">
  <img src="../../assets/readme/mobile/approvals.webp" alt="Activity cards with Reject and Approve once on a pending command" width="220">
  <img src="../../assets/readme/mobile/reply.webp" alt="Writing a reply directly on a card" width="220">
  <img src="../../assets/readme/mobile/working.webp" alt="The Working filter with Stop and Send direction on a running thread" width="220">
  <img src="../../assets/readme/mobile/minima.webp" alt="The Minima home: one question and the composer" width="220">
</p>

| On a card | What it does |
| :--- | :--- |
| **Approve once** and **Reject** | Answer a command request from the card. |
| **Write a reply** | Answer the agent's last message without leaving Home. |
| Suggested replies | Short one-tap answers. See [Suggested replies](#replies). |
| **Stop** and **Send direction** | Interrupt a running turn, or tell it where to go next. |
| **All**, **Pinned**, **Active**, **Working** | Narrow the feed. |

Prefer a quiet start? Pick **Minima** under Settings, Appearance. It opens to a single prompt, with your threads one scroll away.

<a id="workflows"></a>

## Inside a thread

| You want to | Use |
| :--- | :--- |
| Follow the work | The live transcript. Finished steps fold into one row, and requests that need you stay visible. |
| Interrupt politely | **Queue** sends your message when the turn ends. **Steer now** joins the running turn, on Claude Code, Codex, Cursor, Pi, Oh My Pi and Antigravity. Other agents queue. |
| Fix a queued message | Edit it in place. It keeps its position and attachments. |
| Change model or effort | The model picker. You can type an exact model ID that discovery does not list. |
| Change how much it may do | **Ask first**, **Allow edits**, **Automatic** or **Full access**. Full access runs commands and edits without asking. |
| Add context | Photos, files, camera, file and skill mentions, or another conversation. |
| Find something | **Find in thread** from the header. |
| Quote one part of a message | Long press the message and choose **Quote part**. |
| Keep it on one objective | See and edit the thread goal. |
| Review the code | **Changes** reads the thread's checkout. **Files** browses the project from the daemon's project root. |
| Run a command yourself | **Terminal**, if your device role allows it. |
| See helpers and processes | **Agents** and the agent count above the reply box. |
| Open a result | **Preview** for a live page, plus artifacts, connectors and plugins from the thread menu. |
| Change agent | **Hand off to another agent**. A new conversation starts with the context. The old process and uncommitted files stay where they are. |
| Put it away | Pin, snooze for 30 minutes or an hour, or archive. |

<p align="center">
  <img src="../../assets/readme/mobile/models.webp" alt="Model picker with effort levels, Fast, UltraCode and the permission mode" width="220">
  <img src="../../assets/readme/mobile/permissions.webp" alt="Permission modes: Ask first, Allow edits, Automatic and Full access" width="220">
  <img src="../../assets/readme/mobile/queue.webp" alt="One queued message that sends when the current turn ends" width="220">
</p>

A send that fails keeps your draft. Stop is a separate button from send. Which actions appear depends on the agent and on the daemon's version, so if something is missing after updating the phone, update the computer too.

<a id="start"></a>

## Start something new

<p align="center">
  <img src="../../assets/readme/mobile/new-thread.webp" alt="New thread screen with Build, Explore and Review starters" width="220">
  <img src="../../assets/readme/mobile/library.webp" alt="Thread list with search and pinned, running and recent sections" width="220">
  <img src="../../assets/readme/mobile/limits.webp" alt="Plan limits for Codex and Claude Code with reset times" width="220">
</p>

- **New thread.** Choose the project or **Free chat**, the agent and the model, then type. Adding a folder that exists on the computer makes it visible on the desktop too.
- **Threads.** Search everything, or look at Working and Pinned only.
- **Menu.** Notes, projects, pull requests, schedules, activity, limits and usage, **Resume a session**, and Settings. By default the bottom bar shows **Home**, **Pals** (bot icon), **Tasks**, and **Menu**, with **Search** beside it.
- **Limits and usage.** Plan limits with their reset times, and estimated cost by agent, model or day. The cost is an estimate from list prices, not your bill.

<a id="pals"></a>

## Pals on your phone

**Pals** sits right beside **Home** in the default phone bottom bar (using the bot icon) and at the top of the tablet sidebar. **Schedules** stays in **Menu** by default, and you can reorder or hide dock entries under **Settings, Bottom bar**.

- **Pals list.** Pinned Pals appear first, then by recent activity, with one status mark per row (waiting, error, unread, or paused). Tap to open the Pal's chat, use `+` to create a new Pal from scratch or a preset, and long press a row to pin, hide (with Undo), duplicate, or delete.
- **Pal chat and panel.** Pal threads stay out of the Home activity feed and ordinary thread lists. The chat header shows the Pal's avatar, name, and status; tapping it opens the Pal panel for **Profile**, **Personality**, **What you know about me**, **Model**, **Memory**, and lifecycle actions (**Pause** or **Resume**, **Restart**, **Delete**).
- **Memory receipts.** Replies that read or save memories show clickable receipt rows underneath, opening the entry editor.
- **Older computers.** If the connected daemon predates Pals, the app detects it automatically and hides Pals controls cleanly.

See [Work with Koko Pals](../../GUIDE.md#koko-pals) for desktop group chats, chat channels, and portable packages.

<a id="notes"></a>

## Notes and tasks

<p align="center">
  <img src="../../assets/readme/mobile/notes.webp" alt="Notes grouped into Global and a project" width="220">
  <img src="../../assets/readme/mobile/tasks.webp" alt="Tasks grouped by status" width="220">
  <img src="../../assets/readme/mobile/task.webp" alt="A task with status, priority, project and Send to agent" width="220">
</p>

**Notes** are grouped as pinned, global, project, thread and deleted. Deleted notes can be restored for 30 days. Markdown saves about 600 ms after you stop typing, and again when you leave the app. If someone else changed the note first, your draft is kept and you choose **Keep mine** or **Load theirs**. A new note appears once it first saves. Thread notes reach an agent through its context tools. They are not added to every prompt.

**Tasks** move through inbox, to do, running, needs review and done. A card holds the criteria, notes, runs and follow-ups. Long press to change simple properties, or to delete with undo. **Send to agent** picks the project, agent, model, isolation and prompt, then starts it in the background or opens it. A `koko://task/<id>` link inside a note shows the task's live status.

<a id="machines"></a>

## Several computers

The first computer you pair is the phone's primary connection. Through it the phone finds your other machines, checks each one's Ed25519 identity, and gets a scoped grant for it. Then Home, Threads and the iPad sidebar show one combined list, with the computer's name on every thread. **All machines** narrows or widens it, and a computer that is offline shows what was last known.

Changes, files, terminals, approvals, running turns and follow-ups always go to the computer that owns the conversation. Notes and tasks can be listed from everywhere, but a write goes to the computer that stores that record.

<a id="settings"></a>

## Settings

<p align="center">
  <img src="../../assets/readme/mobile/settings.webp" alt="Settings, split into this phone and the connected computer" width="220">
  <img src="../../assets/readme/mobile/appearance.webp" alt="Appearance: theme, Home style and surface effects" width="220">
  <img src="../../assets/readme/mobile/suggestions.webp" alt="Suggested replies settings with the on device model selected" width="220">
</p>

| On this phone | On the computer you pick |
| :--- | :--- |
| Appearance: light, dark or system, text size, Full or Minima Home, surface effects | General: permissions, worktrees, notifications |
| Suggested replies | Agents, accounts and delegation |
| Bottom bar: order and hide sections (defaults to Pals and Tasks beside Home; Schedules lives in Menu). Home and Search always stay | Limits and usage, connectors and plugins |
| Machines and app updates | Computer use, system, paired devices and Tailscale |

**Surface effects** are Adaptive Glass, Native Glass, Frosted or Solid. Native Glass blurs what is behind it on iOS and Android 12 or newer, and can slow scrolling.

<a id="remote-control"></a>

### Remote control

Open a machine's menu and choose **Remote control** to see its screen. Someone at that computer has to turn it on and allow this phone first, see [the guide](../../GUIDE.md#remote-control).

| Your finger | Touch | Trackpad |
| :--- | :--- | :--- |
| Tap | Clicks there | Clicks at the pointer |
| Drag | Scrolls | Moves the pointer |
| Two fingers | Tap for a right click, pinch to enlarge, drag to move the enlarged picture | Tap for a right click, drag to scroll, pinch to enlarge |
| Hold | Let go for a right click, move to drag | Let go for a right click, move to drag |

The keyboard button types on the computer, with escape, tab, arrows and the modifier keys in a row above it. Pictures stop while Koko is in the background, and none is stored.

<a id="replies"></a>

### Suggested replies

By default they are written **on the device**, from local rules, and cost no tokens. You can choose a connected model instead: Codex, or OpenRouter with your own key. That model receives a preview of the latest reply, up to 600 characters, and may use your plan or credits. **Learn my style** keeps counts and common phrases on the phone, and only a casing preference goes to a model.

<a id="privacy"></a>

## What stays on the phone

| Stored | Where | Protection |
| :--- | :--- | :--- |
| Paired computers and the current one | `koko.ink.machines`, `koko.ink.active` | SecureStore |
| The token for each computer | `koko.ink.token.<id>` | SecureStore, one entry per computer |
| Lists for offline reading | `koko-machine-cache.json`, `koko-list-cache.json` | Size limited. These are not covered by the transcript encryption |
| Transcripts you opened | `koko-transcripts.db` | AES-GCM with a key in the Keychain or Keystore |

Transcript snapshots are limited to 64 threads and 64 MB, and unused ones expire after seven days. Removing a computer clears its copies, and removing the last one clears the cache. Deleting on the phone cannot erase a copy already inside a backup. Upgrading from an older version moves the old `koko.ink.environments` record inside the app's own storage and drops old plain text snapshots.

**No push while suspended.** The app does not register for background push notifications, so it will not wake your pocket. Your agents keep running on the computer, and the app catches up when you open it.

<a id="develop"></a>

## Develop it

You need Node 22 or newer, pnpm 11.25.0, and Android Studio or Xcode.

```sh
cd apps/mobile
pnpm install --frozen-lockfile
pnpm android          # build and install on Android
pnpm ios              # macOS only
pnpm start --lan      # then serve JavaScript to the installed dev client
```

| Command | Use it for |
| :--- | :--- |
| `pnpm start:go --lan` | Trying JavaScript changes in an Expo Go that supports SDK 58. Its network policy and plugins differ from a standalone build. |
| `pnpm exec expo run:ios --configuration Release --device` | A release build on a connected iPhone. |
| `pnpm typecheck` | TypeScript. |
| `pnpm test` | The Node test suite. |
| `pnpm exec expo-doctor` | Project health. |
| `pnpm export` | A production iOS bundle. |

The design kit is at `koko://dev-kit` in a development build, or `exp://<host>:<port>/--/dev-kit` in Expo Go.

<details>
<summary>Pair a physical iPhone to Expo Go from the command line</summary>

```sh
xcrun devicectl device process launch --device <udid> --terminate-existing \
  --payload-url "exp://<lan-ip>:<metro-port>/--/pair?<invitation query>&autoconnect=1" host.exp.Exponent
xcrun devicectl device capture screenshot --device <udid> --destination shot.png
```

</details>

### Where the code lives

| Area | Entry point |
| :--- | :--- |
| Screens and navigation | `app/` |
| State and reconnection | `src/state/runtime.ts` |
| Composer, messages, approvals, files and terminal | `src/features/` |
| Settings screens | `src/features/settings/` |
| Several computers | `src/machines/` |
| Native UI kit and appearance | `src/ui/` |
| Protocol and transcript projection | [`packages/koko-client`](../../packages/koko-client) |
| Config plugins for native builds | `plugins/` |

### How it behaves

**Transcripts.** A subscription is acknowledged before the screen fills. The app folds every event and merges buffered ones after the snapshot's sequence number. Streaming updates are grouped about every 32 ms. Recent history loads first, about 60 entries, and older pages load as you scroll up. A memory cache and encrypted snapshots open threads faster without skipping the authorization check. An older daemon may send the whole history at once.

**Terminal.** xterm 6.0.0 and addon-fit 0.11.0 are bundled, so nothing loads from a CDN. The web view that draws the terminal never receives the device credential. To change a terminal asset, rebuild the [generated bundle](src/generated/README.md) with its pinned packages:

```sh
XTERM_PACKAGES=/path/to/scratch node apps/mobile/scripts/build-terminal.mjs
```

**Networking.** Native sockets send authorization headers and the trusted app origin `tauri://localhost`. Browser clients use single use tickets. `plugins/withAndroidLocalNetworking.js` turns on the private LAN and Tailscale traffic an Android release needs, so check route behavior in a standalone build and not only in Expo Go.

**Platform details.** The kit supports scalable text, both appearances and reduced motion. iOS uses native controls and SF Symbols. Android draws Material Symbols and its own sheets, menus and alerts. When you change a modal, keep the keyboard, Back, dismissal and focus return working. On iOS, wait for a sheet to finish closing before opening camera, files or photos. The camera patch needs `expo-camera` built from source, which the package config already asks for, so test capture on a real iPad with multitasking.

### Check these by hand

- Open a long transcript, scroll up far enough to load history, then let new text stream in. Your reading place should hold, and **Latest** should return you to the end.
- Rotate and resize on iPad with the sidebar open.
- On Android, try Back and sheet dismissal with the keyboard showing.
- In the terminal, try Control, composed Unicode input, tab switching, resizing and restore.
- Return to the app from the background on both platforms.

Run the shared transcript tests whenever you change event projection, and check pairing, permission requests, typing and closing a sheet on the real platform when you touch them.

<a id="eas"></a>

## Build for release or over the air

The repository has no active EAS project, and over the air updates are off, so the app's own **App updates** screen says they are not configured. To set up your own signed updates, provide `KOKO_OTA_ENABLED=1`, `KOKO_EAS_PROJECT_ID` and `KOKO_OTA_CERTIFICATE` (the public certificate; keep the private key somewhere else), then install a new native build. Expo's runtime fingerprint decides compatibility. Older signed updates for the same runtime can still be accepted or used by recovery.

An SDK upgrade or a native config change means regenerating and rebuilding the ignored native folders. The preview and production EAS profiles raise native build numbers on each build. Make sure the daemon supports an RPC before shipping a phone feature that needs it. The [release runbook](../../RELEASING.md#maintain-the-workflow-and-mobile-version) gives the order.
