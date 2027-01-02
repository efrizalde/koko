# Resource budgets

The externally reachable parsers, queues, and concurrent tasks, and the budget each one runs
under. A client that stays inside these budgets is served; past them it is refused, queued
briefly, or disconnected at the transport, never allowed to grow daemon memory without bound.
Update this file in the same change that moves a number.

## Client WebSocket (`crates/koko-daemon/src/ws.rs`, `ws_lanes.rs`, `ws_deflate.rs`)

| Surface | Budget | Past the budget |
| :--- | :--- | :--- |
| Inbound message (plain and machine sockets) | 64 MiB | Transport closes the socket before parsing |
| Inbound frame | 16 MiB | Transport closes the socket before parsing |
| Compressed message after inflate | 64 MiB | Protocol error, socket closes |
| Requests in flight per connection | 16 control / 16 standard / 8 slow lane permits | Waits up to 2 s for a permit, then `CAPACITY_EXCEEDED` |
| Requests waiting for a permit | 128 per connection | Refused at once with `CAPACITY_EXCEEDED`, no task spawned |
| Terminal input lane | 1024 frames | Socket read waits; backpressure reaches the client |
| Terminal input queue | 256 KiB queued per terminal | Input past the bound is refused whole with an error; other terminals keep working |
| Outbound queue | 64 frames and 8 MiB of serialized bytes (one oversized answer may use the whole byte budget) | Producers wait; a send stuck 30 s closes the connection |
| Event subscriptions | 64 per connection | Subscribe refused with `CAPACITY_EXCEEDED`; held subscriptions keep working |
| Thread-to-project cache | 4096 entries per connection | Answers recomputed instead of cached |
| JSON nesting | Parser recursion limit | Parse error; the error never echoes frame content |

Authorization runs after parsing and before dispatch on every request, and a revoked or
expired principal is refused per request and disconnected. Malformed frames get a parse
error carrying line and column only, never frame content: the parser's own message is
not sent, since it can quote a supplied value such as a wrong `jsonrpc` version.

## Machine relay (`crates/koko-daemon/src/network/relay.rs`)

| Surface | Budget | Past the budget |
| :--- | :--- | :--- |
| Streams per client | 32 | Waits up to 10 s for a place, then 429 |
| Inbound streams per member machine | 128 | Waits up to 10 s for a place, then 429 |
| Streams per daemon | 256 | Waits up to 10 s for a place, then 429 |
| Stream flow control | Credit window per stream; one oversized message may overdraw once | Sender waits for credit; cancellation wakes it |
| Stream chunk size | 16 KiB | Bodies are cut into chunks, never buffered whole |

## Remote control (`crates/koko-daemon/src/screen/`, `crates/koko-screen/`)

| Surface | Budget | Past the budget |
| :--- | :--- | :--- |
| Devices connected at once | 1 | Refused with who is connected |
| Question on the controlled screen | 1 at a time, 60 s | Refused; after a no, that device waits 30 s, doubling to 1 h |
| Pictures a viewer waits for | 4 | Refused |
| Pictures per second | 30, or 8 with less data | The next one waits; only changed areas are sent |
| Unacknowledged pictures | 2 from Koko's own viewers | Quality falls before the delay grows |
| Mouse and keyboard events per request | 128 | Invalid params |
| One picture from the helper | 1 MiB of header, 48 MiB of image | The session ends |
| No request from the viewer | 20 s | The session ends |
| No mouse or keyboard | 30 min, or 4 h when only watching | The session ends |
| Devices and visits remembered | 50 and 20 | The oldest is dropped |

A 1920 by 1080 screen that scrolls without a pause costs about 40% of one processor core and 6.5 MB a second at the controlled computer. A still screen costs nothing but one look every 45 ms.

## HTTP (`crates/koko-daemon/src/http.rs`, `lib.rs`, `native_tools_mcp.rs`, `previews/proxy.rs`)

| Surface | Budget | Past the budget |
| :--- | :--- | :--- |
| Any buffered request body, daemon wide | 64 MiB | Body extractor refuses it before the handler runs |
| Pairing, pair claim, and thread snapshot JSON | 16 KiB | Refused before parsing or authentication |
| Asset upload (`POST /assets`) | 50 MiB, buffered whole | Refused with 413; nothing is written |
| Attachments per message (every composer, `packages/koko-client/src/attachmentBudget.ts`) | 20 files, 100 MiB in total, 50 MiB for one file, on every route including local and LAN | Refused in the composer before reading or uploading, with the reason; a bigger file is given to the agent by its path on the chat's computer |
| Session exchange (`POST /session`) | No body is read; the bearer header is the whole input | A body is never buffered or parsed |
| Native tools, askpass, and browser routes | 1 MiB request body | Body extractor refuses it |
| Native tools answer | 2 MiB total, 256 KiB of text | Replaced with a too large error |
| Native tool sessions | 1024 | New session refused until one is released |
| Preview proxy request and answer | Streamed both ways, never buffered whole; no byte cap | Connect waits 2 s; a read idle for 30 s ends the stream |
| Preview tickets | 64 held, 10 min sliding expiry, 2 h hard cap | Oldest ticket is evicted; expired tickets answer 404 |

Typed path segments and query strings settle inside the handler, after
authentication where the route has it, with one fixed line (`invalid path`, `invalid query`): the extractor's own rejection quotes the
value it could not parse, and malformed input never echoes content. The small JSON
routes carry their own budget because the daemon wide limit is sized for
asset uploads, and a body extractor buffers the whole body before a handler can
authenticate. Pairing, pair claim, and the machine network offer, merge, and session
routes parse their JSON by hand after their cheap refusals (origin, offer rate limit,
shutdown), never through an extractor that would answer first: a malformed body gets
one fixed line and never echoes its content, since parser messages quote supplied
values such as an unknown enum variant. The preview proxy is the one surface with no
byte cap: it forwards a dev server page to a ticket holder, and buffering or capping
it would break large pages and uploads to that dev server. Its cost is bandwidth and
an open stream, not daemon memory.

## Agents' browser (`crates/koko-daemon/src/browser_use/`)

One headless Chrome serves the whole daemon, with a private context per chat. It starts at the first use and
leaves when no chat has used it for 10 minutes.

| Surface | Budget | Past the budget |
| :--- | :--- | :--- |
| Chats with a live browser | 6 | The chat idle longest is put away; its tabs reopen when it is used again |
| Idle chat browser | 10 min | Put away; cookies stay in daemon memory until the chat closes |
| Chats remembered | 64 | The oldest is forgotten with its cookies |
| Tabs in one chat | 10 | A new tab is refused, a pop-up is closed |
| One tool call | 55 s | Ends with what it has done; the agent repeats the call to go on |
| Page text in one answer | 20,000 characters; 120 lines by default, 500 at most | Cut, with the offset to read on |
| Console and network log | 200 entries each a tab | Oldest is dropped |
| Proxy connections of one chat | 256 | New one is refused |
| Live view | One held request a viewer, 10 s; pictures only while someone watches, each sent after the last one arrived | A slow viewer gets fewer pictures, never a backlog |
| Downloads | None | Refused |

Measured on a 4-core Linux VM with a debug build (`browser_use::live_tests::measures`), median and worst: the
first open 260 ms with the browser's start, later opens 170 and 174 ms, reading a page of 800 controls 74 and
79 ms, a press with its report 133 and 141 ms, a screenshot 133 and 141 ms. A page that never stops painting
sends a viewer 23 pictures a second of 14 kB each. The browser holds 285 MB with one such chat, and nothing once
it is put away.

## Verification

- Deterministic mutation stress over the client-frame parsers runs in the daemon test suite
  (`resource_budget_tests` in `ws.rs`): a fixed seed mutates seed frames 20,000 ways and
  asserts no panic and no frame content in parse errors, plus nesting-bomb rejection.
  The same shape covers the snapshot body and the pairing, offer, merge, and session
  JSON bodies in `http.rs`.
- Lane, outbox, and relay limits carry their own unit tests beside the code.

## Not yet covered

- Coverage-guided fuzzing (a `cargo-fuzz` target run in CI) is not set up; the deterministic
  mutation stress above is the regression net until it is.
- No sustained-load harness records memory, latency, handle count, or task cleanup over
  time; reconnect churn and cancelled sessions are covered by the existing connection
  tests, not by a soak run.
- There is no global cap on simultaneous client connections; per-connection budgets bound
  what each one costs, and connection count is tracked for the idle-exit decision. The
  same holds for HTTP requests, asset uploads, and preview proxy streams: each one is
  bounded in memory, their count is not.
