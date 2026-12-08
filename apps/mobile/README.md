# Keep up with agents from your phone

The Koko companion is an Expo SDK 58 and React Native client for Android and iOS. Your computer hosts the agents. From the phone you can watch a turn, respond to a request, open a diff, or queue the next prompt while that computer stays reachable.

<p>
  <img src="../../assets/readme/mobile-android.png" alt="Koko’s unpaired Android home screen" width="245">
  <img src="../../assets/readme/mobile-pairing.png" alt="Android pairing sheet with QR and manual entry" width="245">
</p>

These captures show the first-use controls on a Pixel emulator with a local 0.1.1 build. The current screen keeps the same connection options. The address and code in the images are placeholders.

<a id="run"></a>

## Install a build or run your own

Pick the Android APK from [GitHub Releases](https://github.com/efrizalde/koko/releases/latest). The APK can carry a mobile-specific version. For local development install Node, pnpm 11.25.0, and Android Studio or Xcode for the target. Native builds support the `koko://` scheme and the project’s config plugins.

```sh
cd apps/mobile
pnpm install --frozen-lockfile
pnpm android
pnpm start --lan
```

Use `pnpm ios` on macOS. The ordinary start command targets an installed dev client. Use `pnpm start:go --lan` with an Expo Go version compatible with SDK 58 to test JS-level changes. Expo Go’s network policy and available plugins differ from the standalone binary. The development palette gallery is available at `exp://<host>:<port>/--/dev-kit`.

<a id="pair-with-a-machine"></a>

## Connect the first computer

1. In the desktop environment menu, ask for a pairing invitation.
2. On the phone, open **Connect your computer**. Scan the code or enter the address and six digits. You can also open a complete `koko://pair` link.
3. Once connected, open Threads and inspect a conversation from that host. Renew an expired invitation at the computer.

The computer must remain awake and reachable. For a real device use an address on your own reachable LAN or tailnet. The phone’s loopback is its own device unless a simulator shares the host network. Prefer HTTPS and explicitly acknowledge a permitted private cleartext route when needed. Keep the daemon out of public exposure.

An Agent pairing can supervise threads and use configured agent tools. Elevated Operator or Admin credentials require explicit consent and expose additional RPCs. The daemon checks every request. Manual tokens are verified before saving. An invitation redeemed once stores a credential in device storage, so a failed live reconnect can be retried in Machines.

<a id="machines"></a>

## Read the right machine’s thread

The first pair becomes the phone’s primary connection. The phone remains a client, while the shared MachineSet discovers peers, validates their Ed25519 identity evidence, and receives scoped device grants through the primary. With several machines, Home, Threads, and the iPad sidebar combine lists and label each thread’s host. **All machines** limits or expands the view. An offline item shows its last known state.

Changes, files, terminal, approvals, active turns, and follow-ups route to the conversation’s owner. Notes and Tasks may list records across the network, but writes go to the machine that stores each record. The primary is preferred for network-wide operations when it is online.

Device records and individual machine tokens are stored separately in SecureStore. Lists have bounded disk caches. Opened transcripts use AES-GCM with a device Keychain or Keystore key. Their 64-thread and 64 MB snapshot limits expire unused entries after seven days. Machine/thread IDs, cache cursors, and list metadata have separate storage semantics. Removing a machine clears its saved copies, and removing the final one clears the cache. Upgrades discard old plaintext snapshots. Local deletion does not erase copies in an existing backup.

| Stored item | Key or file | Reader |
| :--- | :--- | :--- |
| Device machine records and current ID | `koko.ink.machines` and `koko.ink.active` | Runtime and machine switcher |
| Machine bearer | `koko.ink.token.<id>` | Connection for that verified machine |
| Offline lists | `koko-machine-cache.json` and `koko-list-cache.json` | Project and thread lists, Notes, and Tasks |
| Transcript snapshots | `koko-transcripts.db` | The conversation opener, followed by live events from its stored cursor |

Migration from the old `koko.ink.environments` record stays within the app sandbox. The hub holds cached lists until the current connection’s first refresh completes. This avoids showing an empty list while a remote machine is still reconnecting. Cross-application records require a fresh pairing.

<a id="workflows"></a>

## Do the next useful thing from the thread

| If you need to… | Use |
| :--- | :--- |
| Pick a place to work | The project chooser above the composer. Adding an existing host path makes it visible on desktop too. |
| Change model or effort | The model picker. You can enter an exact model ID even if discovery does not list it. |
| Read the agent’s progress | The live transcript. Completed work compresses into an expandable row and active requests stay visible. |
| Add context | The attachment controls, file and skill mentions, or a referenced conversation. |
| Review code | Changes reads the thread checkout. Files browses from the daemon’s project root. |
| Run a shell or inspect agent processes | Terminal or Agents & processes, subject to the device role and installed provider. |
| Hand off a conversation | Start a new agent conversation using source context. The original running process and uncommitted files do not move. |
| Follow up during an active turn | Queue a later message, or choose Steer now for native in-turn input on supported Codex and Pi sessions. |

Editing a queued prompt keeps its position and attachments. A failed submit keeps the draft. Stop is separate. Provider changes and daemon capabilities affect which actions appear. If updating the phone leaves a feature unavailable, check the daemon’s version too.

## Notes, tasks, and attached output

**Notes** are ordered by pinned, global, project, thread, and deleted groups. Deleted items stay recoverable for 30 days. Markdown editing saves after roughly 600 ms and when leaving the app. Revision conflicts preserve your local draft and offer **Keep mine** or **Load theirs**. A new note becomes visible at its first save. Thread notes are available through context tools rather than automatically added to every prompt.

**Tasks** group inbox, to do, running, needs review, and completed state. Open a card to see criteria, notes, the associated runs, and follow-ups. Long-press changes simple properties or deletes with Undo. Run-owned state follows daemon events. **Send to agent** selects project, provider, model, isolation, and prompt, then can start in the background or open the run. A `koko://task/<id>` reference can show live task status in a note.

Open **Connectors and plugins** or **Artifacts** from the thread’s menu. Claude uses its local plugin scopes and sign-in flow. Codex connects on its provider browser page. Local HTML/SVG previews have an isolated origin, short-lived access, and no external network requests. Hosted Claude publications require the native capability and its success receipt. **Share and versions** opens Claude’s own controls. See the [desktop field guide](../../GUIDE.md#reviews-and-visual-replies) for the corresponding desktop actions.

## Develop the native screens and transport

| Owner | Entry point |
| :--- | :--- |
| Routes and navigation | `app/` |
| App state and reconnection | `src/state/runtime.ts` |
| Composer, messages, approval, files, and terminal | `src/features/` |
| Native UI kit and appearance | `src/ui/` |
| Protocol and projection | `packages/koko-client` |

Subscription acknowledgment gates hydration. The client folds all events and merges buffered events after the snapshot sequence. UI notifications for streams are coalesced around 32 ms. Recent history loads first, with earlier pages requested as you scroll. A bounded in-memory cache and encrypted disk snapshots improve opening speed without skipping fresh authorization checks.

The terminal bundles xterm 6.0.0 and addon-fit 0.11.0 without a CDN. The terminal WebView handles terminal bytes without receiving the device credential. Rebuild the [generated bundle](src/generated/README.md) with its pinned packages when making a terminal asset change.

Native sockets carry authorization headers and the existing trusted app origin `tauri://localhost`. Browser clients use single-use tickets. The Android release manifest explicitly enables expected private LAN and Tailscale networking through `plugins/withAndroidLocalNetworking.js`. Check declared route behavior in a standalone Android build as well as in Expo Go.

The shared kit supports scalable text, both appearances, and reduced motion. iOS uses native controls and SF Symbols. Android draws Material Symbols and custom sheets, menus, and alerts. Respect keyboard, Back, dismissal, and focus restoration when changing a modal. iOS attachment actions must wait for native dismissal before opening camera, files, or photos. The camera patch requires building `expo-camera` from source for the iOS capture path, including iPad multitasking.

### Mobile interaction cases to check

Open a long transcript at the bottom, scroll far enough to fetch older history, then receive a streaming update while reading earlier content. The app should keep the reading anchor, and **Latest** should take you back without changing the lower inset. Stable row identities retain expanded tool blocks. Recent pages contain about 60 projected entries; compatible older daemons can return complete history.

The app reveals incoming assistant text in bounded updates. A completed turn, off-screen row, or reduced-motion setting should catch up without waiting for decorative reveal. Cached closed threads may still receive live events, and a replay-complete signal lets the phone keep a valid cached page. Reconnects can fall back to a fresh snapshot. Rotate and resize on iPad with its sidebar open, and check Android Back and sheet dismissal with the keyboard and system chrome visible.

The terminal uses its own keyboard controls and ordered PTY writes. Test Control, Unicode composition, tab switching, resizing, and restore. The terminal’s idle and open states use different layout assumptions. For camera verification include a real iPad multitasking layout, since a simulator or an already-open modal cannot prove AVFoundation’s native capture path.

## Verify with a scratch host

```sh
cd apps/mobile
pnpm typecheck
pnpm test
pnpm exec expo-doctor
pnpm export
```

Re-run shared transcript tests when changing event projection. Verify pairing, permission requests, keyboard input, and closing a sheet on the actual platform when those behaviors change. Test foreground recovery on Android and iOS. Mobile does not register suspended push notifications. The agent can keep running on the computer, and the mobile client restores on foregrounding.

<a id="eas"></a>

## Prepare a native or OTA build

The repository does not configure an active EAS project and keeps OTA disabled. To provision your own signed setup, configure `KOKO_OTA_ENABLED=1`, `KOKO_EAS_PROJECT_ID`, and `KOKO_OTA_CERTIFICATE` with the verified project and public certificate. Keep the private signing key elsewhere. Install a new native build to establish these settings. Expo’s runtime fingerprint checks compatibility. Older signed updates for that runtime can still be accepted or used by recovery.

An SDK upgrade or native config change requires regenerating and rebuilding the ignored native project directories. Physical iOS builds require Apple signing and registered devices. Preview and production EAS profiles increment native build numbers. Match the daemon’s RPC support before publishing a phone-only feature. See the [release runbook](../../RELEASING.md#maintain-the-workflow-and-mobile-version) for release ordering.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Run</summary>

```sh
pnpm exec expo run:ios --configuration Release --device
```

</details>

<details>
<summary>Pair with a machine</summary>

```sh
xcrun devicectl device process launch --device <udid> --terminate-existing \
  --payload-url "exp://<lan-ip>:<metro-port>/--/pair?<invitation query>&autoconnect=1" host.exp.Exponent
xcrun devicectl device capture screenshot --device <udid> --destination shot.png
```

</details>

<details>
<summary>Implementation</summary>

```sh
XTERM_PACKAGES=/path/to/scratch node apps/mobile/scripts/build-terminal.mjs
```

</details>
