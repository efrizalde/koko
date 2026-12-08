# Make a change to Koko

The [product introduction](README.md) helps you install the app. This page is for contributors building it, reproducing issues, or opening a change. Use the repository’s [agent and developer instructions](AGENTS.md) when choosing what to run locally.

## Find the owner of the behavior

| If the change affects… | Read… |
| :--- | :--- |
| Requests, events, and compatibility | `crates/koko-protocol` defines the JSON-RPC 2.0 wire contract, thread events, scoped authentication, and the `koko-schema` exporter. |
| Persistence after restart | `crates/koko-store` owns SQLite WAL, event records, and projections. |
| Running agents, approvals, files, and terminals | `crates/koko-daemon` serves these through the authenticated daemon endpoint. |
| A single harness | `crates/koko-drivers` contains the native integration for that harness. |
| Terminal commands and binary packaging | `crates/koko-cli` implements commands. `crates/koko` ships the daemon and CLI binaries. |
| Git operations | `crates/koko-git` handles checkpoints, snapshots, worktrees, and diffs. |
| Shared client behavior | Rust clients use `crates/koko-client`. The React desktop and mobile apps share the TypeScript client in `packages/koko-client`. |
| What users see | `apps/gpuix` is the native desktop app. `apps/mobile` is the Expo SDK 58 phone and tablet companion. |

<a id="find-the-smallest-feedback-loop"></a>

## Keep the check as small as the change

Inspect `node scripts/dev-verify.mjs` before editing and run it with `--run` when the diff is ready. It reports the affected areas and the exact verification commands it selected. A desktop text change generally needs typechecking and a check of the affected scene. A schema change needs both clients to agree with the daemon. The [verification rules](AGENTS.md#tests-and-checks) spell out where the tier increases.

For docs, confirm that headings and links resolve, the commands still match the entry points, and screenshots actually show the states they describe.

> [!TIP]
> Use `node scripts/dev-clean.mjs` to inspect Rust cache size, duplicate dependency folders, and merged worktrees before pruning anything.

## Boot a scratch desktop

Use the Rust version in [rust-toolchain.toml](rust-toolchain.toml), Node 22, pnpm 11, and Bun. Run the following from the repository root in a POSIX shell. If your platform needs a native addon build, follow the [native instructions](apps/gpuix/native/README.md) for the pinned fork instead of changing dependencies ad hoc.

```sh
cargo build -p koko
scratch="$(mktemp -d)"
./target/debug/kokod --data-dir "$scratch/daemon" --port 4199
```

In a second shell, set `scratch` to that same directory and start the app with separate client state.

```sh
cd apps/gpuix
pnpm install --frozen-lockfile
KOKO_DATA_DIR="$scratch/daemon" KOKO_CLIENT_CONFIG_DIR="$scratch/client" pnpm dev
```

The desktop reuses a compatible, authenticated daemon if it finds one. Managed startup remembers the app port in `desktop.port`, advertises its live endpoint in `daemon.port`, and can keep serving other clients after the window closes. Desktop startup may replace an older incompatible local daemon. When configured through `KOKO_URL`, the daemon stays under the external operator’s control.

A release build of the CLI and daemon uses `cargo build --release -p koko`. See [desktop packaging](apps/gpuix/packaging/README.md) for installable artifacts. macOS local builds usually sign ad hoc, while published bundles use the persistent self-signed Koko identity. If a local build loses its Screen Recording grant after replacement, reauthorize that build in system settings.

## Work on the companion

Open [the mobile handbook](apps/mobile/README.md) for the native build and Expo Go paths. Install dependencies only for the mobile task at hand. Use Android Studio for Android development and a Mac with Xcode for iOS. Connect the development client to scratch data so its approvals and tasks cannot affect your regular sessions.

The [publication runbook](RELEASING.md) explains the feature-branch flow, channel tags, and signing boundaries.
