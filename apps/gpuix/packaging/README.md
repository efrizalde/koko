# From a desktop binary to an installable release

The package contains the native addon, compiled Bun entry point, daemon, CLI, icons, fonts, and applicable WebView resources. Get end-user packages from [GitHub Releases](https://github.com/efrizalde/koko/releases/latest). Use the [publication workflow](../../../RELEASING.md) when building anything users will download.

| Target | Artifact | Install and update |
| :--- | :--- | :--- |
| macOS | App bundle and DMG | Drag the app into Applications or use a verified installer. Desktop updates replace the app bundle. |
| Windows x64 | NSIS setup executable | Installs for the current user. The updater checks the release signature before starting silent setup. |
| Linux x64 | AppImage, deb, rpm | AppImage can update in place. Distribution packages announce updates with the new file and package-manager command. |

## Build a Mac app with the matching daemon

From GPUIX run `bun scripts/package-app.ts` with the pinned addon and a matching pair of Rust binaries. `--arch x64` cross-targets the Intel Bun executable from Apple Silicon and requires the corresponding addon and Rust binaries. Use `KOKO_BIN_DIR` for a nondefault binary folder. An exploratory cross-architecture build can use `--test` to give the app its own ID and name. Check a supported target with the Rosetta verification helper.

The output is `dist/Koko.app`, with app ID `dev.koko.gpuix`. The script signs the nested dylibs and executable plus the outer bundle. Local builds default to ad hoc when `KOKO_CODESIGN_IDENTITY` is absent. Release jobs import the self-signed Koko identity into a throwaway keychain. Gatekeeper still treats downloads as unnotarized. A persistent identity provides a stable designated requirement, and system privacy or Keychain prompts can still appear. The local bundler does not install a login item or change PATH.

<a id="windows-x64-beta"></a>

## Windows setup and update

Run `scripts/bundle-gpuix-windows.sh` in Git Bash on Windows with Bun, NSIS, the MSVC redistributable files, the pinned addon, and the release binaries. Use the lower-level `package-app.ts --windows` path when checking packaging without release signing. `--no-installer` keeps the staged app directory, `--no-vc-runtime` omits the copied MSVC runtime, and `--no-webview` omits that optional component. The first output target is Windows 10 1809 or later on x64.

| Installed component | Practical effect |
| :--- | :--- |
| `%LOCALAPPDATA%/Programs/Koko` | Default location, with overrides for existing installs or explicit silent setup. |
| `Koko.exe`, native addon, and `kokod.exe` | The GUI, renderer, and daemon resolve bundled resources locally. |
| `bin/koko.exe` | The terminal client lives under `bin` with its own required runtime DLLs. Setup can append that one directory to user Path without replacing another Koko CLI. |
| WebView2 loader and Evergreen setup | Optional in-app previews, artifacts, and Mermaid. Setup runs the Microsoft bootstrapper only when its runtime is missing. A failure leaves the app installed and preview fallbacks available. |
| Shortcuts and registry | Start menu, optional Desktop shortcut, an uninstall entry, and an AppUserModelID of `dev.koko.gpuix` for notifications. |

The WebView2 bootstrapper comes from a pinned known artifact and is checked by hash and Microsoft signature on Windows. The per-user runtime installation can need internet access. Retry behavior distinguishes interactive install from repeated silent updates after a recorded failure.

The installer reads Microsoft’s EdgeUpdate runtime registration before starting the bootstrapper. Setup gives interactive runtime installation up to five minutes and a silent update up to two. A missed silent install records `WebView2BootstrapperFailed` under the user Koko key so later silent updates do not retry endlessly. Interactive setup can retry. Without the runtime, previews can open in the browser and Mermaid remains readable as text.

Uninstall stops only processes belonging to that installed folder, then removes owned binaries, shortcuts, PATH entries, registry keys, and the app’s embedded WebView cache. It preserves saved sessions and settings. The Microsoft runtime stays for other applications. An older Tauri installation has separate app paths and notification IDs. Its earlier Path entry can still take precedence.

<a id="unsigned"></a>

### Why a download can show Unknown Publisher

Current NSIS executables lack Authenticode. Compare the downloaded file’s SHA-256 against the release inventory before launching it. Windows may show **Unknown Publisher** or SmartScreen. Koko’s detached minisign signature authenticates the installer to the app updater. Authenticode is the signature Windows uses for publisher identity.

### How an in-app Windows update is admitted

The `windows-x86_64-gpuix` manifest entry selects the installer. Verification checks the minisign signature, the trusted filename comment, the exact current artifact naming convention, the newer version, and a valid PE header. The app stages the installer in a dedicated temporary directory, asks other environment windows to quit, and launches silent NSIS with the current install folder. Only an installed copy with its uninstaller can self-update.

A running daemon or loaded addon can keep a file locked. Setup moves eligible locked files aside and preserves the process until the normal app/daemon version policy takes over. If an essential file cannot be written, setup fails with exit code 2. Old staged installers are purged on a later start. `KOKO_UPDATE_NO_RELAUNCH=1` checks staging without running the replacement.

The application closes sibling environment windows over its registry pipe, waiting up to ten seconds. Silent setup then allows up to thirty seconds for an installed GUI or files from its own location. The locked-file path uses `.old`, which is cleaned during later setup or uninstall. NSIS expects the install-directory argument `/D=` last and unquoted, so the updater passes it via Start-Process. Verify that the app’s install root, not an older command found first on Path, is the replacement target.

The Windows CI verifier installs, reads shortcuts and paths, smoke-loads the addon, updates across a live daemon, and uninstalls. Real PC verification still needs SmartScreen, multiple displays and scaling, the actual update relaunch, toasts, and a Windows machine without the runtime. The runner can exercise software D3D through WARP.

<a id="linux-packages-beta"></a>

## Linux desktop formats

The Linux entry in `package-app.ts` accepts `--arch x64|arm64` and `--formats appimage,deb,rpm`. Releases currently publish the x64 desktop assets from Ubuntu 22.04. Use the Linux GPUIX addon, Bun, a package-matched `kokod` and `koko`, and the format tools. Debian uses dpkg-dev, rpm uses rpmbuild, and AppImage uses the pinned tool and runtime. Keep the compiled Bun payload intact. Stripping its appended data would break the executable.

Each format installs the same app layout under `/usr/lib/koko-gpuix`, inside the AppImage or under the operating system’s filesystem. Desktop entries and icons use the GPUIX app ID, leaving the retired client’s package paths alone. The deb/rpm install only `koko-gpuix` on PATH. The app’s terminal-command setting can link its CLI separately.

The packages need glibc 2.35 or newer. The x64 Bun target avoids an AVX2 floor. Vulkan loads at runtime, and the graphical stack still needs the appropriate display and driver resources. Generated package dependencies include the linked system libraries and the Vulkan loader. Ubuntu 20.04, Debian 11, and RHEL-family 9 systems fall below the documented glibc floor.

The AppImage’s mount is temporary. It copies the CLI and daemon to a persistent user location or a runtime fallback. Extra windows and relaunches reopen the AppImage itself. A signed, newer type-2 image can replace a writable existing image atomically, with the original file mode. If the install directory is read-only, show a download link. Extraction can run without FUSE and extracted app folders announce updates rather than swapping the containing image.

Linux previews use WPE WebKit when available. Artifact verification rejects broken, absolute, or outside resource symlinks. Keep relative links during folder copies. Preserve the [WPE source and license notices](../../../THIRD_PARTY_NOTICES.md).

In an AppImage, the normal CLI/daemon copy lives under `~/.local/share/koko-gpuix/bin` with an `$XDG_RUNTIME_DIR` fallback. The daemon must not inherit temporary mount paths. Installer scripts stage downloads alongside the target and rename them into place after verifying the detached release signature. AppImage extraction mode is a slower fallback when FUSE is unavailable. The shell launcher and shortcut should follow the current installed path after a replacement.

## Keep notification routing and process lifetime intact

Windows identifies the app through the Start-menu AppUserModelID and the matching app registration. Mac signs the installed bundle for notification delivery. On Linux, preserve the desktop entry and icon. Test a notification in a native environment rather than treating a successful compile as proof of delivery. When changing the compiled Bun entry, check initial app launch, additional environment windows, exit, and app-managed daemon reuse.

The [original packaging record](https://github.com/efrizalde/koko/blob/02d1cca354ff20ef49ed8233d8b61922ab179adc/apps/gpuix/packaging/README.md) preserves earlier native-bundle measurements, rollout notes, and the version-specific shell patch.

## Verify the generated package

Inspect payload, dependencies, desktop entry, app ID, notification behavior, and updater routing separately. A container can verify distribution metadata and installed files. Display validation needs a real or dedicated test display. Verify daemon version selection across installs and store-schema protection before testing rollback against real data.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Build</summary>

```sh
KOKO_BIN_DIR=/path/to/release scripts/bundle-gpuix-windows.sh   # package + sign (SKIP_SIGN=1 to skip)
cd apps/gpuix && bun scripts/package-app.ts --windows              # package only: dist/windows/
```

</details>

<details>
<summary>Build</summary>

```sh
KOKO_BIN_DIR=<folder with stub kokod.exe and koko.exe> \
  bun scripts/package-app.ts --windows --nsis-ansi --out /tmp/win --addon <any file> --no-webview
```

</details>

<details>
<summary>Run and checks</summary>

```sh
KOKO_DATA_DIR=/path/to/gpuix-scratch/data \
  './dist/Koko.app/Contents/MacOS/Koko'
```

</details>

<details>
<summary>Run and checks</summary>

```sh
bun src/shell/verify.fixture.ts bun packaging/pointer-check.ts
bun src/shell/verify.fixture.ts bun packaging/verify.ts bundle
bun src/shell/verify.fixture.ts bun packaging/verify.ts source
bun src/shell/verify.fixture.ts bun packaging/notification-check.ts
pnpm exec tsc --noEmit -p packaging/tsconfig.json
```

</details>

<details>
<summary>Measurements and validation (2026-10-15)</summary>

|  Launch | Sample | CPU | Physical footprint | Metal time / 15 s |
|  --- | --- | ---: | ---: | ---: |
|  Source | 1 | 2.53% | 162 MiB | 0.4 ms |
|  Source | 2 | 2.33% | 162 MiB | 0.0 ms |
|  Initial bundle | 1 | 2.60% | 99 MiB | 0.0 ms |
|  Initial bundle | 2 | 2.33% | 99 MiB | 0.0 ms |
|  Final bundle | 1 | 2.53% | 100 MiB | 0.0 ms |
|  Final bundle | 2 | 2.40% | 100 MiB | 0.0 ms |

</details>

<details>
<summary>Exact unapplied shell patch</summary>

```diff
--- a/apps/gpuix/src/shell/agentToasts.ts
+++ b/apps/gpuix/src/shell/agentToasts.ts
@@ -1,4 +1,4 @@
-import { onEnvironmentChange } from './environment.ts'
+import { environmentKey, onEnvironmentChange } from './environment.ts'
 // Agent event toasts (desktop `state/rpc.ts` `announce`): a turn that finishes or
 // fails, or an agent that needs an approval or an answer, while the reader is not
 // looking at that thread. Finished and failed toasts last 6 s; approval and
@@ -11,6 +11,7 @@
 import { openThread } from '../nav/history.ts'
 import { onLiveEvent } from '../nav/live.ts'
 import { getNav } from '../nav/store.ts'
+import { notifications } from '../native/notifications.ts'
 import { isWindowVisible } from '../native/visibility.ts'
 import { getClient, getState } from '../state.ts'
 import { isWindowFocused } from './window.ts'
@@ -29,6 +30,13 @@
   const startedAt = Date.now()
   const announced = new Map<ThreadId, number>()
   const finished = new Map<ThreadId, string>()
+  const targets = new Map<string, { environment: string; thread: string }>()
+  stops.push(notifications.onClick(id => {
+    const target = targets.get(id)
+    // The native delegate activates the app/window. Never open a thread on a
+    // different daemon after an environment switch.
+    if (target?.environment === environmentKey()) openThread(target.thread)
+  }))
   let enabled = true
 
   const readSettings = (settings: Settings | undefined) => {
@@ -67,6 +75,19 @@
       if (event.turn_id) finished.set(event.thread_id, event.turn_id)
     }
     const title = thread.title || 'Thread'
+    if (!isWindowFocused()) {
+      const id = `agent:${event.thread_id}:${event.seq}`
+      targets.set(id, { environment: environmentKey(), thread: event.thread_id })
+      if (targets.size > 256) targets.delete(targets.keys().next().value!)
+      const body = event.kind === 'turn_failed' ? `Failed: ${event.error}`
+        : event.kind === 'approval_requested' ? `Needs approval: ${event.approval.summary}`
+        : event.kind === 'user_input_requested' ? 'Needs your input' : 'Finished working'
+      void notifications.requestPermission().then(status => {
+        if (status === 'granted' && getClient() === client && enabled && !isWindowFocused()) {
+          return notifications.post({ id, title, body })
+        }
+      }).catch(error => console.error('[notifications]', error))
+    }
     const open = { label: 'Open thread', onClick: () => openThread(event.thread_id) }
     if (event.kind === 'user_input_requested' || event.kind === 'approval_requested') {
       toast(title, {
```

</details>
