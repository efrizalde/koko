# Koko

<picture>
  <source srcset="assets/koko/lockup-bone.svg" media="(prefers-color-scheme: dark)">
  <img src="assets/koko/lockup-carbon.svg" width="210" alt="Koko wordmark">
</picture>

**Start another task while your agent works.** Koko is a local-first workbench for coding agents. Start a conversation on your computer, give a second agent a separate checkout, and come back to the patches when you have time to read them.

[Read in Bahasa Indonesia](README.id.md) · [Get Koko](#install-for-your-platform) · [Follow a first session](#start-a-session) · [Open the handbook](GUIDE.md)

![Koko on Windows with a new conversation open in the Paper Plane example project](assets/readme/desktop-composer.png)

The Paper Plane project is ready for a new conversation. The selectors above the message pick the checkout and starting branch.

<a id="download-koko"></a>

## Install for your platform

Use the asset list on the [latest release](https://github.com/efrizalde/koko/releases/latest). The desktop packages carry both the Rust daemon and the terminal client.

| I use… | File to look for | What to expect |
| :--- | :--- | :--- |
| An Apple Silicon Mac | `aarch64.dmg` | Native app with Metal rendering |
| An Intel Mac | `x86_64.dmg` | The Intel build of the same desktop client |
| Windows 10 or 11, x64 | `x64-setup.exe` | Per-user setup with an optional PATH entry |
| Linux x64 with glibc 2.35+ | AppImage, deb, or rpm | Choose a standalone image or your distribution’s package |
| Android | The mobile APK in the asset list | Install and pair it with a computer running the daemon |
| iPhone or iPad | [Mobile build instructions](apps/mobile/README.md#run) | Build on macOS with Xcode |
| A terminal-only host | The matching daemon and CLI archive | Run the service directly and connect a client when needed |

> [!NOTE]
> Windows can show **Unknown Publisher** for the current installer. Koko publishes a detached signature for its updater and the executable has no Authenticode signature. The [packaging guide](apps/gpuix/packaging/README.md#unsigned) explains the difference and how to check the download.

<a id="your-first-thread"></a>

## Start a session

1. On the computer where the work will happen, install and sign in to an agent harness.
2. Open Koko Desktop, add a Git repository, then choose **New chat**. Begin with a question about the code so you can see which files the agent reads.
3. When you have a second experiment to try, open another conversation and give it a worktree, a separate checkout of the same Git repository.
4. Open each thread’s diff after the turn finishes. Check the branch, files, and commands before bringing changes together.

<details>
<summary>A prompt that makes a good first run</summary>

```text
Trace what happens when a person opens this app for the first time.
Point me to the entry point, the first screen, and the code that
chooses where to go next. Keep the checkout as it is.
```

The answer should give you a small set of files to open while you explore the thread and its tool activity.

</details>

## Pick the agent you already use

Koko talks to native harness interfaces. Run `koko providers` on the daemon host to check which installations the daemon can see. Authentication, selectable models, and permission modes depend on the harness and account.

| Harness | Connection | Details |
| :--- | :--- | :--- |
| Claude Code | Native CLI | [Resume a CLI session](GUIDE.md#resume-a-conversation-started-elsewhere) |
| Codex | App Server | [Choose permissions](GUIDE.md#full-access) |
| OpenCode | Server API | [Select a compatible version](GUIDE.md#opencode-versions) |
| Cursor | Local SDK | [Install and authenticate](GUIDE.md#cursor-sdk) |
| Pi and Oh My Pi | RPC over standard I/O | [CLI and profile setup](GUIDE.md#pi-and-oh-my-pi) |
| Antigravity | The `agy` CLI, with ACP on compatible versions | [Transport and approval behavior](GUIDE.md#antigravity) |

## Follow the work from anywhere

The desktop, CLI, and phone are clients of the same daemon. The machine hosting `kokod` owns the agent processes, SQLite state, files, and running tasks. A remote client needs a route to that machine and credentials scoped to the work it can see.

```mermaid
flowchart LR
    UI["Koko Desktop"] --> Host["kokod on the work machine"]
    Shell["koko CLI"] --> Host
    Mobile["Koko Mobile"] -->|Paired connection| Host
    Host --> Process["Native agent process"]
    Host --> Project["Git project and checkouts"]
    Host --> History["SQLite history and settings"]
```

| When you need to… | Open… |
| :--- | :--- |
| Find where an agent got stuck | The thread’s latest turn and its expandable tool activity |
| Inspect or undo a change | The diff and the thread’s checkpoints |
| Hand off a review | Another thread, or a project Coordinator for recurring work |
| Check a branch on your forge | Pull requests for GitHub or supported GitLab merge requests and pipelines |
| Open output from a running app | The thread’s preview, editor, or terminal |
| Get back to a decision next week | Project Notes and Tasks |

<img alt="Koko’s Android home screen with a button for connecting a computer" width="225" src="assets/readme/mobile-android.png">

To keep an eye on a turn from the phone, generate an invitation from the desktop environment menu. On mobile, tap **Connect your computer** and scan the invitation. The daemon must stay awake and reachable. The [mobile handbook](apps/mobile/README.md#pair-with-a-machine) covers roles and reconnection.

> [!TIP]
> The host keeps session state locally. Providers, connectors, previews, and updates can still contact their own services. See [where traffic goes](NETWORK.md), and enter a requested credential in [the secret card](GUIDE.md#asking-for-secrets).

## Bring the terminal along

Use **Settings → About → Terminal command → Install** to put `koko` on your PATH. The CLI uses the same daemon as the desktop.

```sh
koko providers
koko new -p . --worktree "Trace the first-run flow and list the files to review."
koko threads
koko watch
koko sessions --provider claude-code
```

[More CLI examples](GUIDE.md#command-line) cover follow-ups and continuing a session started elsewhere.

<a id="build-from-source"></a>

## Work on Koko itself

The [contributor handbook](CONTRIBUTING.md) includes a scratch-daemon setup and platform prerequisites. The [desktop](apps/gpuix/README.md), [mobile](apps/mobile/README.md), and [packaging](apps/gpuix/packaging/README.md) pages document each build separately.

| Looking for | Open |
| :--- | :--- |
| Day-to-day workflows | [Koko field guide](GUIDE.md) |
| Release and updater details | [Publication runbook](RELEASING.md) |
| Version highlights | [Release history](CHANGELOG.md) |
| Private vulnerability reports | [Security and disclosure](SECURITY.md) |
| License terms and credits | [MIT license](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md) |

Koko draws on ideas from [T3 Code](https://github.com/pingdotgg/t3code) and [Synara](https://github.com/Emanuele-web04/synara).
