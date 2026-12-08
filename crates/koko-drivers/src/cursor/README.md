# Run the Cursor SDK without coupling agent lifetimes

New local sessions use `@cursor/sdk` 1.4.2 with zod 4.6.7 under the embedded npm lock. Rust supervises one Node host per Cursor account and environment, while each logical session keeps its own native Agent, cancellation state, transcript, and tool capability. The physical SDK package stays beside `sdk/host.mjs` so the SDK can resolve sandbox helpers, lazy chunks, ripgrep, and Tree-sitter modules.

## Install, authenticate, and discover

Use Node 22.13+ and npm. `koko cursor install` stages a pinned install with lifecycle scripts disabled and atomically moves it into `~/.koko/cache/cursor-sdk/1.4.2`. Initial discovery reports missing setup without triggering installation. An opted-in daemon can upgrade an older installed pin in the background without touching running hosts or previous cache directories. A failing update exposes its status and delays retry. Set `KOKO_CURSOR_AUTO_UPDATE=0` to disable that upgrade.

Login, status, and logout can run directly. Daemon clients use the scoped setup RPC and an event that returns a login URL to open on the client machine. The stored browser login is independent of Cursor editor/CLI auth. `CURSOR_API_KEY` takes precedence. Use `KOKO_CURSOR_SDK_DIR`, `KOKO_CURSOR_NODE`, `KOKO_CURSOR_AUTH_FILE`, and `KOKO_CURSOR_STATE_DIR` to isolate fixtures.

## Preserve the choices the account actually made

Opaque model selectors retain model ID and explicitly selected traits. Display catalog defaults without sending them as explicit input. Discard old hidden `cyber=false` values and preserve saved explicit context and fast selections. Unsupported traits should report what to change. The catalog maps known legacy default-account IDs at open while leaving unknown identifiers and original event history intact.

| Koko request | SDK behavior |
| :--- | :--- |
| Auto-review | Enable Cursor’s sandbox and auto-review where supported. |
| Full access | Disable both for the requested native run. |
| Supervised or Accept edits | Reject before creating an agent because the SDK provides no interactive approval channel. |

Koko’s computer-use consent still applies. Native tool white-listing for a Coordinator is not simulated. Windows support depends on Cursor’s sandbox; a failed requested mode must stay a failure.

## Admit, stream, stop, and restore a turn

SDK sessions use `cursor-sdk:<agentId>`. Non-prefixed legacy sessions keep ACP. Cloud IDs are outside the local driver. Opening history neither sends a prompt nor silently substitutes an empty transcript.

For each run, buffer first events until admission has emitted the run start, drain queued deltas before completion, and reconcile the final text in place. Children keep their own origin without being advertised as resumable agents. A cancellation arriving before admission is applied as soon as its run exists. Closing waits for that session’s admission, cancels only its run, and releases its workspace lease.

When an account host crashes, Rust restores confirmed agents with their settings and tool capability. An interrupted turn fails without replaying the prompt, which could already have run. Excessive crashes stop recovery. A previously persisted abandoned run may be cleared once on first resume. An unconfirmed create is never replaced with an empty thread. Backpressure on one receiver retires the affected logical session rather than blocking siblings.

## Keep the heavyweight workspace lease shared

Workspace prewarming can take several sequential network requests. The host keys leases by workspace and policy, shares them across sessions, and relinquishes them after account-host linger, ten minutes by default. A per-send server override forces a new executor and should be avoided. Koko’s per-thread MCP endpoint is forwarded through scoped custom tools rather than included in the shared executor’s identity. Scoped askpass values use an async-local environment rather than replacing ambient process credentials.

Reuse the daemon’s model catalog when it includes the metadata needed by the SDK. Older caches can trigger one fresh discovery per host. Refresh updates the shared catalog without restarting agents. Model policy, history, auth, and `/compress` use the official SDK APIs. Capability tokens and prompt contents stay out of timing and response logs.

## Validate the layer you changed

Use host unit tests for admission, routing, cancellation, and recovery without live SDK credentials. A live isolated test covers authenticated creation, history, idle release, and resume. `KOKO_LIVE_TESTS` changes missing install/auth from a skip into a failure. Timing logs through `koko_drivers::cursor::timing` and `koko::turn_startup` report host load, catalog, prewarm, admission, first event, and first text. Group by logical session and never treat one account’s runtime measurements as a guarantee for other hardware or networks.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>Startup measurements (2026-10-31)</summary>

|  Send → first streamed text | Before | After |
|  --- | ---: | ---: |
|  Next turn, same conversation | 9.6–16.2 s | 2.1–2.3 s |
|  New conversation, warm workspace in the host | (cold) | 2.3–2.6 s |
|  New conversation within the linger window | (cold) | 2.6 s |
|  Fully cold (open + send) | 24.8–31.3 s | 23.2–26.5 s |

</details>

<details>
<summary>Validation</summary>

```sh
node --test crates/koko-drivers/src/cursor/sdk/host.test.mjs
CARGO_INCREMENTAL=0 cargo test -p koko-drivers --lib
CARGO_INCREMENTAL=0 cargo test -p koko-drivers --test live_drivers cursor_completes_a_turn -- --nocapture
```

</details>
