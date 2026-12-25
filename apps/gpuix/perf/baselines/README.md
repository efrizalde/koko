# Performance baselines

One runner, one report shape, every condition. `scripts/perf-baseline.mjs`
records the hardware, OS, build commit and mode, fixtures, and repetitions
next to raw samples and percentile summaries, so two reports can be compared
without guessing what produced them. It measures only what it ran and labels
proxies as proxies.

## What a run covers

| Question | Workload in the report |
| :--- | :--- |
| Cold startup | `app-cold-startup-ms` (spawn to `--ready-pattern`, or to exit) |
| Idle CPU / RSS / PSS / wakeups | `app-idle-cpu-percent-one-core`, `app-idle-rss-bytes`, `app-idle-pss-bytes` and `app-idle-context-switches-per-second` where the OS exposes them (Linux; absent, not zero, elsewhere) |
| Process cleanup | `app-cleanup-ms` plus an orphaned-process count |
| Cached transcript open (data path) | `transcript-recent-60-ms`, `transcript-earlier-120-ms`, `transcript-full-ms` over a deterministic synthetic transcript |
| Daemon RPC history pages | `history-*-rpc-ms`, ingested from the daemon history workload output |
| Transport floor to a daemon | `daemon-connect-ms` (TCP connect, not a full RPC) |
| Frame times | `frame-ms` with counts over 16.7 ms and 33 ms, ingested from a frame-times file |
| Concurrent agents | `simulated-agents-{1,5,10,20}-*` aggregate startup, RSS/PSS, and CPU, kept separate from the application process |

Context switches are the idle wakeup proxy: voluntary plus nonvoluntary
switches over the idle window, per second. A polling loop that never backs
off shows up there even when its CPU percent looks small. PSS and context
switch workloads appear only when the platform exposes the counter, so a
threshold naming one on a platform without it fails as missing instead of
passing on a fabricated zero.

Simulated agents stand in for provider processes for capacity shape only.
Their numbers never fold into the application process numbers, and they say
nothing about a real provider's footprint.

## Run it

Local synthetic suite (no application binary needed):

```sh
node scripts/perf-baseline.mjs --label local --build-mode release --runs 5 \
  --out perf-local.json
```

Against a built daemon or desktop binary, with a readiness marker:

```sh
node scripts/perf-baseline.mjs --label desktop --build-mode release --runs 5 \
  --exec /path/to/kokod --ready-pattern 'listening' --idle-seconds 30 \
  --out perf-desktop.json
```

Daemon history RPC pages come from the existing ignored workload; capture its
output and ingest it rather than duplicating the harness:

```sh
cargo test -p koko-daemon --lib remote_tests::measure_remote_history_pages \
  -- --exact --ignored --nocapture > history-bench.log 2>&1
node scripts/perf-baseline.mjs --label history --runs 3 \
  --history-bench-file history-bench.log --out perf-history.json
```

Frame times from the desktop harness (one number or one JSON object per
line):

```sh
node scripts/perf-baseline.mjs --label frames --frame-times-file frames.log \
  --out perf-frames.json
```

## Mobile and tailnet conditions

Run the same command where the condition is real and say so with
`--condition`. From a phone or another tailnet host, point `--connect` at the
daemon endpoint to record the transport floor under every RPC, and ingest
frame or history captures taken on that device:

```sh
node scripts/perf-baseline.mjs --label phone-tailnet --condition tailnet \
  --connect <daemon-host>:<port> --runs 20 --out perf-tailnet.json
```

The condition label records where a report was taken. It does not upgrade a
local run into a mobile or tailnet measurement, and a connect time is not an
RPC round trip. IPv6 endpoints use bracket form, `--connect [fd7a::1]:4711`.
A connect that gets no answer fails after 10 seconds instead of hanging, so
a dead endpoint reads as a failed run, not a stalled one.

## Long-duration stability

`--soak-seconds` extends the application window and samples RSS/PSS and CPU
through it. The ready pattern still has to appear within 30 seconds of
spawn, whatever the soak length: a marker that never appears fails the run
instead of publishing a startup number for it, and only an output tail is
kept in memory, so a chatty daemon cannot grow the runner over a long soak. A 24 to 72 hour run is the same command with a long window on
hardware that can be left alone; short runs do not substitute for it:

```sh
node scripts/perf-baseline.mjs --label soak-24h --build-mode release --runs 1 \
  --exec /path/to/kokod --ready-pattern 'listening' --soak-seconds 86400 \
  --out perf-soak.json
```

## Regression thresholds

Thresholds are calibrated per environment from repeated reports on that
environment, never copied between machines. The file maps a workload to
`median_max`, `p95_max`, or `max_max`; a named workload missing from the
report fails the check, so a measurement that stops running cannot pass
silently. An empty file, unknown keys, empty limit sets, and non-numeric
limits are rejected before the run starts, and an ingest file with no
samples fails instead of publishing an empty workload. Exit code 2 means
a violation.

```sh
node scripts/perf-baseline.mjs --label ci --condition ci --runs 5 \
  --thresholds thresholds.json --out perf-ci.json
```

`thresholds.example.json` in this folder shows the shape with generous
synthetic-suite limits. Replace every number with values calibrated on the
machine that will enforce them, and read the report's variance
(`cv_percent`) before tightening: a threshold inside the run-to-run spread
is a flake generator, not a budget. CI wiring for the threshold command is a
workflow change and lands separately; the command itself is CI-ready as
shown.

## Comparing reports

Compare only matched workloads: same fixture sizes, repetitions, build mode,
and condition, with hardware and commit read from each report's
`environment` block. Percentiles are nearest-rank, so a p95 from three runs
is the slowest run; publish the raw samples with any summary, and do not
draw tail conclusions from a handful of repetitions. Competitor numbers
belong in a report only under matched workloads with explicitly documented
versions, recorded the same way.
