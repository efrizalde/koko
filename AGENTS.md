# Working rules for this checkout

Read this file before coding. For UI work also read the Voice section of
`DESIGN.md` first.

## Copy rules, always

- No AI slop text in the UI. Never use an em dash or a double hyphen as a
  dash in user-facing copy. Use a comma, a colon, a period, or a shorter
  sentence. Short plain labels, no corporate filler, no buzzwords.
- A lone dash as an empty-value placeholder is fine. Shell and CLI syntax
  (`set --`, flags) is not copy and stays as is.
- Smallest complete change wins: reuse what exists, no new abstraction,
  option, or dependency for a few lines. Deletion beats addition.
- Rust floor: no production `unwrap` or `expect`, no silent drop of a
  fallible result, every `unsafe` carries a `// SAFETY:` comment, every
  `#[allow]` carries a reason, never hold a lock guard across `.await`.

Use a focused local feedback loop. The [GitHub CI workflow](.github/workflows/ci.yml) carries the full pull-request and cross-platform coverage. A local change in one area does not call for `cargo test --workspace`.

## Which edits travel furthest

| Boundary | Maintained here | Risk and first check |
| :--- | :--- | :--- |
| Protocol crate | JSON-RPC 2.0 and `koko-schema` | **High.** Every Rust crate and both TypeScript clients may need changes. |
| Store crate | SQLite WAL, events, and projections | **Medium–high.** Its `lib.rs` and schema affect daemon state. |
| Daemon crate | `kokod` and its 2,000+ tests | **Medium**, rising to **high** in access, network, preview, self-update, and app-tool code. |
| Drivers crate | Claude, Codex, OpenCode, Pi, Oh My Pi, Cursor, and other integrations | **Medium.** Target the affected harness. |
| Git crate | Checkpoints, snapshots, diffs, and worktrees | **Low–medium.** About 100 fast tests. |
| Rust client and CLI | WebSocket connection and terminal commands | **Low.** About 12 client tests and 55 CLI tests. |
| Binary crate | Packaging entry points for `kokod` and `koko` | **Low.** |
| TypeScript client | Shared transport and transcript projection | **Medium.** Use the Node tests. |
| GPUIX | Desktop React client on Bun | **Low–medium.** Use TypeScript and Bun checks. |
| Mobile | Expo SDK 58 companion | **Low.** Use the app’s TypeScript and Node tests. |

<a id="tests-and-checks"></a>

## Choose a verification tier

Run the scorer before and after changing files. Run the selected commands via the second invocation to obtain the handoff receipt.

```sh
node scripts/dev-verify.mjs
node scripts/dev-verify.mjs --run
```

| Tier | Score | Local target | Verification shape |
| :--- | :---: | :---: | :--- |
| T0, Loop | 0–10 | About 65%, or 95% for docs only | Check the affected crate without linking, or typecheck the affected app. |
| T1, Surgical | 11–30 | 85% | Formatting, clippy for the affected crate with warnings denied, and module-filtered nextest. For JS, use the affected app and script checks. |
| T2, Crate + Contract | 31–65 | 92% | Full affected crate checks plus the triggered contract or security checks. |
| T3, Full Gate | 66–100 | 98% | Workspace clippy and nextest with relevant JS and release suites. |

The path-based minimums take precedence:

- Changes confined to TypeScript, GPUIX, mobile, or scripts run without Cargo.
- Every `crates/koko-protocol/**` change reaches at least T2 and checks the protocol crate, TypeScript client tests, and GPUIX typechecking.
- Changes below the daemon’s `access`, `network`, `previews`, `self_update`, or `app_tools` paths reach T2 and run `cargo nextest run --profile security`. The 16 targeted tests are configured in `.config/nextest.toml`.
- Store `lib.rs`, `schema.rs`, and migration edits reach T2 and check `koko-store`.
- Workspace manifests, the Rust toolchain pin, Cargo configuration, and nextest configuration push verification toward T3.

Tests should wait for an observable condition or event. The [flaky test reporter](scripts/report-flaky-tests.mjs) is a reference for finding fixed delays. If nextest is missing, the verifier falls back to Cargo’s test runner.

Record the **Risk**, **Checks**, and **Confidence** lines from the receipt in the handoff. Include scope, check verdicts and timing, and coverage left to CI.

```markdown
- **Risk:** score/100 (tier and name), followed by the changed scope.
- **Checks:** commands executed, their pass or fail results, and timing.
- **Confidence:** local percentage and coverage left for CI.
```

## Share caches and guard disk space

1. Keep sequential work in the main checkout. Create another worktree only for genuinely concurrent branches or agents.
2. Share `CARGO_TARGET_DIR`, or share the target setting through a parent Cargo config, unless multiple builds must run concurrently. On temporary worktrees, set `CARGO_INCREMENTAL=0` to avoid another 10–19 GB build tree.
3. Install mobile dependencies only for work under `apps/mobile`. Run the GPUIX native updater only when editing the native fork.
4. Preview cleanup through `node scripts/dev-clean.mjs`. After checking the paths, use `--clean-incremental --apply` for compiler intermediates or `--prune-merged-worktrees --apply` for eligible checkouts.

## Tune Rust on your own machine

Set local Cargo preferences in `~/.cargo/config.toml`. These options keep useful line tables for the workspace and omit dependency debug information.

```toml
[profile.dev]
debug = "line-tables-only"

[profile.dev.package."*"]
debug = 0
```

Choose a fast platform linker such as rust-lld on Windows MSVC, or mold/lld on Linux. Install cargo-nextest if you want local process isolation and the same security profile CI uses.

## Pull requests and screenshots

Before creating or updating a PR, read the [PR template](.github/pull_request_template.md) and use it for the body, including when passing `--body` or `--body-file` to `gh`. Keep the **Screenshots** section in every PR. Capture and embed the images without waiting for the user to ask.

- **Existing desktop or mobile UI**: show **Before** from the base and **After** from the PR head side by side. Match the state, data, viewport and theme. Include each affected style and capture both light and dark themes for color or material changes.
- **New UI**: show the new surface in use under **What's new**.
- **No UI change**: write “No UI change” and explain why in one line.

For desktop captures, use the [GPUIX visual fixture harness](apps/gpuix/visual/) with a seeded daemon. Inspect the images before publishing. If a state genuinely cannot be captured, name it and explain the blocker in **Screenshots**.

After publishing, read back the PR body with `gh pr view <number> --json body`. Verify the images load for reviewers and the verification receipt matches the head. Refresh affected screenshots and checks whenever the UI changes during review.

## Git commit convention

Every commit subject follows `[<module>] <type>(<scope>): <subject>`, where the bracket is a global identifier / module name for the area the commit touches, for example `[daemon]`, `[desktop]`, `[mobile]`, `[store]`, or `[release]`. After a blank line, `- ` bullets describe each change, then a blank line and `Net change: +N insertions, -N deletions across N files` with the real numbers from `git diff --stat`. No AI attribution anywhere: no Co-Authored-By lines, no "Generated with" lines, and no session links, in commits, pull request bodies, the changelog, or tags.
