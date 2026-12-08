# Diagnose physical footprint from a long desktop session

In the October 23, 2026 session, Activity Monitor reported 880 → 727 MB after 8.4 hours with a 1,105 MB peak. Footprint categories pointed to JavaScript allocator residency, IOSurface, and IOAccelerator. Stable native object counts and an idle plateau helped distinguish the spike from the earlier [autorelease leak](../ramfix/README.md).

The desktop memory logger writes JSONL once per minute in the client configuration directory, rotating once at 4 MiB. It records physical footprint and peak, RSS, JavaScript heap/capacity/external memory, pane state, and related counters. Compare those signals together before calling a retained allocation a leak.

In replay, decoding large images caused transient allocations. Smaller image work and prompt release reduced the peak and improved post-navigation recovery. Active conversations in development React exposed a separate retention path. When retesting, label the React build and workload, include the peak as well as the settled point, and capture evidence in a scratch environment.

## Retained reference material

These listings preserve recorded values and reproducible command or code examples from the original notes. Follow the prerequisites above and treat old timing outputs as revision-specific.

<details>
<summary>The fix</summary>

|  Orchestrator replay | Peak footprint | Large allocations, max | After, at Home |
|  ---|---:|---:|---:|
|  before (3 runs) | 620 / 673 / 728 MB | 172–211 MB | 264–274 MB |
|  after | **308 MB** | **25 MB** | 258 MB |

</details>

<details>
<summary>Running</summary>

```sh
D=/Users/mymac/projects/ade-gpuix-scratch/memlog-real   # stripped store copy + `env -i` daemon on :4391
export KOKO_DATA_DIR=$D NAPI_RS_NATIVE_LIBRARY_PATH="/Applications/Koko GPUIX.app/Contents/Resources/gpuix-native.darwin-arm64.node"
bun perf/memlog/real.ts open <thread> [thread ...]           # open, all history, visit, Home
KOKO_MEMLOG_REPLAY=<thread> bun perf/memlog/real.ts replay  # stream it back; KOKO_MEMLOG_ROUNDS for a soak
KOKO_IMAGE_FILES=0 bun perf/memlog/images-check.ts before <thread>   # thread and lightbox captures
bun perf/memlog/session.ts <label> <streamed thread> <thread ...>      # the normal session above
bun perf/memlog/live.ts <label> <thread> [passes] [minutes]           # live turns via the replay binary
bun perf/memlog/socket.ts <raw|fold> <thread> [passes]                # the same, client only
bun perf/memlog/doc-churn.ts <reply.md> [rounds] [replies] [step]     # native streaming documents, no painting
```

</details>
