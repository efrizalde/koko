// Focused synthetic check for the shared transport: replay frame throughput and
// a burst of events.lagged. Run: node packages/koko-client/tests/transport-perf.mjs
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { KokoClient } from "../src/client.ts";
import { PROTOCOL_VERSION } from "../src/types.ts";

const INFO = { protocol_version: PROTOCOL_VERSION, environment_id: "env" };
const FRAME_COUNT = 50_000;
const LAGGED_BURST = 200;

function fakeDaemon() {
  let subs = 0;
  const sockets = [];
  return {
    sockets,
    createSocket() {
      const socket = {
        readyState: 1,
        sent: [],
        close() {},
        send(text) {
          const frame = JSON.parse(text);
          socket.sent.push(frame);
          const reply = (result) =>
            queueMicrotask(() =>
              socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) }),
            );
          if (frame.method === "daemon.info") reply(INFO);
          else if (frame.method === "events.subscribe") {
            reply({ subscription_id: `s${++subs}`, head_seq: 1000, replay_ready: true });
          } else reply({});
        },
        notify(method, params) {
          socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", method, params }) });
        },
      };
      sockets.push(socket);
      queueMicrotask(() => socket.onopen?.());
      return socket;
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function eventFrames(subscriptionId) {
  const frames = new Array(FRAME_COUNT);
  for (let i = 0; i < FRAME_COUNT; i++) {
    frames[i] = JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: { subscription_id: subscriptionId, event: { seq: 1001 + i, thread_id: "t1", kind: "x" } },
    });
  }
  return frames;
}

async function replayRun(frameEvent) {
  const daemon = fakeDaemon();
  const client = new KokoClient(
    { url: "ws://127.0.0.1:1/ws", token: "t" },
    { createSocket: daemon.createSocket, heartbeatMs: 600_000, log: () => {} },
  );
  try {
    client.connect();
    await flush();
    let processed = 0;
    client.subscribeEvents({ thread_id: "t1", after_seq: 0 }, () => processed++);
    await flush();
    const socket = daemon.sockets[0];
    // Drop the replay pass for the control arm by ending before feeding.
    if (!frameEvent) {
      socket.notify("events.ready", { subscription_id: "s1", head_seq: 1000 });
      await flush();
    }
    const frames = eventFrames("s1");
    const start = performance.now();
    for (let i = 0; i < frames.length; i++) socket.onmessage({ data: frames[i] });
    const ms = performance.now() - start;
    assert.equal(processed, FRAME_COUNT);
    return { ms, processed };
  } finally {
    client.close();
  }
}

async function laggedRun() {
  const daemon = fakeDaemon();
  const client = new KokoClient(
    { url: "ws://127.0.0.1:1/ws", token: "t" },
    { createSocket: daemon.createSocket, heartbeatMs: 600_000, log: () => {} },
  );
  try {
    client.connect();
    await flush();
    client.subscribeEvents({ thread_id: "t1" }, () => {});
    await flush();
    const socket = daemon.sockets[0];
    const before = socket.sent.length;
    for (let i = 0; i < LAGGED_BURST; i++) socket.notify("events.lagged", {});
    await flush();
    await flush();
    const sent = socket.sent.slice(before);
    return {
      subscribes: sent.filter((f) => f.method === "events.subscribe").length,
      unsubscribes: sent.filter((f) => f.method === "events.unsubscribe").length,
      status: client.status,
    };
  } finally {
    client.close();
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

const withReplay = [];
const withoutReplay = [];
for (let i = 0; i < 3; i++) {
  withReplay.push((await replayRun(true)).ms);
  withoutReplay.push((await replayRun(false)).ms);
}
const lagged = await laggedRun();
assert.equal(lagged.status, "open");
console.log(JSON.stringify({
  replay_frames: FRAME_COUNT,
  replay_ms_median: Number(median(withReplay).toFixed(2)),
  no_replay_ms_median: Number(median(withoutReplay).toFixed(2)),
  lagged_burst: LAGGED_BURST,
  ...lagged,
}));
