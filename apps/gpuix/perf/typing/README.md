# Typing responsiveness under live streams

`bench.ts` launches the GPUIX app in the background against the in-memory PR/live fixture and types one character per `keystrokes` automation RPC. Every key requires painted-text confirmation from `getPaintedText`; the raw painted run must match the entire expected input after each key, including trailing spaces. It then reports RPC and painted latency, native frame work, and fixture delivery counts.

Synthetic input only: no OS keyboard events, clipboard, or live provider. Timing is automation RPC to painted confirmation, not physical key-to-photon latency. Native submissions are CPU scene submissions, not display FPS.

## Windows AOT comparison

On Windows x64, use the same patched addon, WebView DLL, daemon and CLI for
all four builds. From `apps/gpuix`, with the normal Windows packaging inputs:

```powershell
# Use the release workflow's Bun for the control and all benchmark runs.
bun scripts/package-windows.ts --no-installer --out dist/windows-control
& C:\path\to\bun-1.5\bun.exe scripts/package-windows.ts --no-installer --out dist/windows-jit
& C:\path\to\bun-1.5\bun.exe scripts/package-windows.ts --trim --no-installer
& C:\path\to\bun-1.5\bun.exe scripts/package-windows.ts --aot --no-installer
```

The plain JIT build isolates the version change. Both `--trim` and `--aot`
trim the runtime. Only `--aot` enables ahead-of-time
compilation and embeds the patched native addon. Keep each payload together
and compare whole payload sizes because the JIT builds ship the addon separately.
Neither flag allows installer creation.

Before timing, run the packaged smoke check from PowerShell. It loads the
native addon and asks both workers to render an SVG, without starting a daemon.

```powershell
$env:KOKO_GPUIX_SMOKE = '1'
try {
  foreach ($variant in 'control', 'jit', 'trim', 'aot') {
    $app = Start-Process -FilePath "dist/windows-$variant/payload/Koko.exe" -WindowStyle Hidden -Wait -PassThru
    if ($app.ExitCode -ne 0) { throw "Smoke check failed for $variant" }
  }
} finally {
  Remove-Item Env:KOKO_GPUIX_SMOKE
}
```

Run each workload separately. This order puts every build in every slot once.
Use the release Bun to drive every executable, including the 1.5 builds.

```powershell
foreach ($task in 'typing', 'scroll') {
  $round = 0
  foreach ($order in 'control jit aot trim', 'jit trim control aot', 'trim aot jit control', 'aot control trim jit') {
    $round++
    foreach ($variant in $order.Split(' ')) {
      $entry = "dist/windows-$variant/payload/Koko.exe"
      $out = "dist/$task-$round-$variant.json"
      if ($task -eq 'typing') {
        bun perf/typing/bench.ts --entry=$entry --scenarios=foreground --rate=2000 --seconds=8 --keys=120 --key-interval=60 --out=$out
      } else {
        bun perf/typing/scroll.ts $entry $out
      }
      if ($LASTEXITCODE) { throw "Failed $task round $round on $variant" }
    }
  }
}
```

Check every key painted, stream deliveries succeeded and scrolling covered
similar distances. The scroll fixture opens a 160-turn Markdown thread and
sends 160 wheel events paced at 60 Hz. It records RPC time separately because
a slow response can delay the next event. Compare `input.paintedMs.p95` on the
foreground scenario and `frames.p95` on scroll, in milliseconds. Report the
individual runs alongside their median. A regression in either blocks a rollout.
Scene submission intervals measure CPU pacing, not physical display FPS.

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
