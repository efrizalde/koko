# Typing responsiveness under live streams

`bench.ts` launches the GPUIX app in the background against the in-memory PR/live fixture and types one character per `keystrokes` automation RPC. Every key requires painted-text confirmation from `getPaintedText`; the raw painted run must match the entire expected input after each key, including trailing spaces. It then reports RPC and painted latency, native frame work, and fixture delivery counts.

Synthetic input only: no OS keyboard events, clipboard, or live provider. Timing is automation RPC to painted confirmation, not physical key-to-photon latency. Native submissions are CPU scene submissions, not display FPS.

## Scenarios

| Scenario | Composer context | Workers | Live stream |
| :--- | :--- | :---: | :--- |
| `idle` | linked thread | 0 | none |
| `foreground` | linked thread | 0 | tool output deltas on the linked thread |
| `background` | fresh draft | N | N workers emit tool output deltas on the daemon-wide subscription |
| `draft-idle` | fresh draft | 0 | none |

`idle`, `foreground`, and `background` are the default list. `draft-idle` is opt-in: it isolates fresh-draft layout from the stream rate and worker list, with no live traffic to check.

Run from `apps/gpuix` with the patched addon:

```sh
NAPI_RS_NATIVE_LIBRARY_PATH=<patched-addon> bun perf/typing/bench.ts
bun perf/typing/bench.ts --scenarios=draft-idle --out=typing-draft-idle.json
bun perf/typing/bench.ts --scenarios=foreground --rate=3500 --seconds=4 --out=typing.json
```

Options: `--scenarios`, `--rate`, `--workers`, `--seconds`, `--keys`, `--key-interval`, `--paint-poll`, `--paint-timeout`, `--settle`, `--entry`, `--json`, `--out`. Defaults stay `idle,foreground,background`; `--workers` applies only to `background`.

The run exits non-zero on any scenario failure: rejected fixture RPCs, subscription mismatches, routing or grouping mismatches, painted input mismatches (including whitespace), fixture send failures, unrouted events, missing notifications, missing pump or live-stats data in streaming scenarios, or unexpected traffic in no-stream scenarios.

## Fixture checks

`fixture.test.ts` drives `src/pulls/verify.fixture.ts` over a loopback WebSocket without launching the app. It checks legacy single-thread delivery, daemon-wide and thread-scoped subscriptions, subscription floors (`head_seq`), grouping only opted-in live `tool_call_output_delta` frames with matching payload settings, single-target frames omitting `additional_subscription_ids`, non-delta fan-out, unsubscribe, and dropped targets.

```sh
bun test perf/typing/fixture.test.ts
```
