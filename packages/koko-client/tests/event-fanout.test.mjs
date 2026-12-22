// Grouped live `tool_call_output_delta` notifications: one frame can address
// several subscriptions on the same socket. Every matching subscription must
// still receive the event, with its own reap progress, seq dedup, unsubscribe
// and throw isolation.
import test from "node:test";
import assert from "node:assert/strict";
import { KokoClient } from "../src/client.ts";
import { LiveProgress } from "../src/liveProgress.ts";
import { PROTOCOL_VERSION } from "../src/types.ts";
import { trackClients, until } from "./clients.mjs";

const track = trackClients();

function fakeDaemon(options = {}) {
  const sockets = [];
  let nextSub = 0;
  const daemon = {
    sockets,
    headSeq: options.headSeq ?? 0,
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
          if (frame.method === "daemon.info") reply({ protocol_version: PROTOCOL_VERSION, environment_id: "env" });
          else if (frame.method === "events.subscribe")
            reply({ subscription_id: `s${++nextSub}`, head_seq: daemon.headSeq, replay_ready: true });
          else reply({});
        },
        notify(method, params) {
          socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", method, params }) });
        },
        event(subscriptionId, event, additional) {
          const params = { subscription_id: subscriptionId, event };
          if (additional) params.additional_subscription_ids = additional;
          socket.notify("event", params);
        },
      };
      sockets.push(socket);
      queueMicrotask(() => socket.onopen?.());
      return socket;
    },
  };
  return daemon;
}

function connect(daemon, options = {}) {
  const logs = [];
  const client = track(
    new KokoClient(
      { url: "ws://127.0.0.1:1/ws", token: "t" },
      { createSocket: daemon.createSocket, heartbeatMs: 60_000, log: (m) => logs.push(m), ...options },
    ),
  );
  client.connect();
  return { client, logs };
}

const delta = (seq, delta = "x") => ({
  seq,
  thread_id: "t1",
  at: "2026-12-20T00:00:00Z",
  kind: "tool_call_output_delta",
  tool_call_id: "call-1",
  delta,
});

async function subscribed(client, socket, params, handler) {
  const before = socket.sent.filter((f) => f.method === "events.subscribe").length;
  const sub = client.subscribeEvents(params, handler);
  await until(
    () => socket.sent.filter((f) => f.method === "events.subscribe").length > before && sub.lastSeq !== undefined,
    "the subscription answer",
  );
  return sub;
}

test("3500 grouped live deltas reach the global LiveProgress and thread tap once each", async () => {
  const daemon = fakeDaemon();
  const { client } = connect(daemon);
  await until(() => client.status === "open", "the client to open");
  const socket = daemon.sockets[0];
  const progress = new LiveProgress();
  let progressChanges = 0;
  progress.subscribe(() => progressChanges++);
  const globalSeq = [];
  const threadSeq = [];
  await subscribed(client, socket, { include_tool_output: false }, (event) => {
    globalSeq.push(event.seq);
    progress.note("machine", event);
  });
  const thread = await subscribed(client, socket, { thread_id: "t1", include_tool_output: false }, (event) => {
    threadSeq.push(event.seq);
  });
  const subscribes = socket.sent.filter((f) => f.method === "events.subscribe");
  assert.equal(subscribes.length, 2);
  assert.deepEqual(subscribes.map((f) => f.params.shared_live_tool_output_deltas), [true, true], "new clients opt in by default");

  const started = performance.now();
  for (let seq = 1; seq <= 3500; seq++) {
    // Alternate the primary subscription so neither role depends on which ID the daemon picked.
    if (seq % 2 === 1) socket.event("s1", delta(seq), ["s2"]);
    else socket.event("s2", delta(seq), ["s1"]);
  }
  await until(() => globalSeq.length === 3500 && threadSeq.length === 3500, "both subscriptions to receive every delta");
  const elapsed = performance.now() - started;
  assert.deepEqual(globalSeq, Array.from({ length: 3500 }, (_, i) => i + 1));
  assert.deepEqual(threadSeq, Array.from({ length: 3500 }, (_, i) => i + 1));
  assert.equal(progress.get("machine", "t1"), Date.parse("2026-12-20T00:00:00Z"));
  assert.ok(progressChanges > 0);
  assert.equal(globalSeq.length * 2, 7000, "7000 callbacks from 3500 grouped wire frames");
  assert.ok(elapsed < 5_000, `3500 grouped frames should stay fast: ${elapsed}ms`);
  client.close();
});

test("old daemon wire and explicit opt-out stay legacy; single-target frames omit the extension", async () => {
  const daemon = fakeDaemon();
  const { client } = connect(daemon);
  await until(() => client.status === "open", "the client to open");
  const socket = daemon.sockets[0];
  const legacySeq = [];
  const singleSeq = [];
  await subscribed(client, socket, { include_tool_output: false, shared_live_tool_output_deltas: false }, (event) =>
    legacySeq.push(event.seq),
  );
  await subscribed(client, socket, { thread_id: "t1", include_tool_output: false }, (event) => singleSeq.push(event.seq));
  const subscribes = socket.sent.filter((f) => f.method === "events.subscribe");
  assert.equal("shared_live_tool_output_deltas" in subscribes[0].params, false, "false omits the opt-in param");
  assert.equal(subscribes[1].params.shared_live_tool_output_deltas, true);

  // Legacy daemon shape: one notification per subscription, no additional IDs.
  socket.event("s1", delta(1));
  socket.event("s2", delta(1));
  assert.deepEqual(legacySeq, [1]);
  assert.deepEqual(singleSeq, [1]);
  // Duplicate seq is ignored per subscription.
  socket.event("s2", delta(1));
  assert.deepEqual(singleSeq, [1]);
  client.close();
});

test("a grouped delta isolates unsubscribe and throws, and never delivers to stale subscriptions", async () => {
  const daemon = fakeDaemon();
  const { client } = connect(daemon);
  await until(() => client.status === "open", "the client to open");
  const socket = daemon.sockets[0];
  const removed = [];
  let removeSecond = false;
  const first = await subscribed(client, socket, { include_tool_output: false }, (event) => {
    if (removeSecond && event.seq === 1) second.unsubscribe();
  });
  const second = await subscribed(client, socket, { thread_id: "t1", include_tool_output: false }, (event) =>
    removed.push(event.seq),
  );
  removeSecond = true;
  socket.event("s1", delta(1), ["s2"]);
  assert.deepEqual(removed, [], "a subscription removed by the earlier handler gets no event");
  // The next frame still names the removed subscription; byRemoteId no longer maps it.
  socket.event("s1", delta(2), ["s2"]);
  assert.deepEqual(removed, []);
  first.unsubscribe();

  let throwing = true;
  const thrown = [];
  const thrower = await subscribed(client, socket, { include_tool_output: false }, (event) => {
    if (throwing && event.seq === 1) throw new Error("handler boom");
  });
  const survivor = await subscribed(client, socket, { thread_id: "t1", include_tool_output: false }, (event) =>
    thrown.push(event.seq),
  );
  assert.throws(() => socket.event("s3", delta(1), ["s4"]), /handler boom/);
  assert.deepEqual(thrown, [1], "a throwing sibling does not block the other subscription");
  // Both seq cursors advanced before the throw, so the duplicate is not delivered again.
  throwing = false;
  socket.event("s3", delta(1), ["s4"]);
  assert.deepEqual(thrown, [1]);
  // A stale frame for a subscription unsubscribed before delivery is ignored.
  thrower.unsubscribe();
  survivor.unsubscribe();
  socket.event("s3", delta(2), ["s4"]);
  assert.deepEqual(thrown, [1]);
  client.close();
});

test("a grouped handler mutation stays local to that subscription's copy", async () => {
  const daemon = fakeDaemon();
  const { client } = connect(daemon);
  await until(() => client.status === "open", "the client to open");
  const socket = daemon.sockets[0];
  const firstSeen = [];
  const secondSeen = [];
  await subscribed(client, socket, { include_tool_output: false }, (event) => {
    firstSeen.push(event.seq);
    event.seq = 999;
    event.delta = "mutated";
    event.tool_call_id = "changed";
  });
  await subscribed(client, socket, { thread_id: "t1", include_tool_output: false }, (event) => {
    secondSeen.push({ seq: event.seq, delta: event.delta, tool_call_id: event.tool_call_id });
  });
  socket.event("s1", delta(1, "original"), ["s2"]);
  assert.deepEqual(firstSeen, [1]);
  assert.deepEqual(secondSeen, [{ seq: 1, delta: "original", tool_call_id: "call-1" }]);
  // The shared seq cursor advanced before handlers ran, so the duplicate stays dropped.
  socket.event("s1", delta(1, "original"), ["s2"]);
  assert.deepEqual(firstSeen, [1]);
  assert.deepEqual(secondSeen, [{ seq: 1, delta: "original", tool_call_id: "call-1" }]);
  socket.event("s1", delta(2, "next"), ["s2"]);
  assert.deepEqual(firstSeen, [1, 2]);
  assert.equal(secondSeen.length, 2);
  assert.deepEqual(secondSeen[1], { seq: 2, delta: "next", tool_call_id: "call-1" });
  // A non-tool event carrying extra IDs is delivered only to its primary subscription.
  const extra = [];
  await subscribed(client, socket, { include_tool_output: false }, (event) => extra.push(event.seq));
  await subscribed(client, socket, { thread_id: "t1", include_tool_output: false }, (event) => extra.push(event.seq));
  socket.event("s3", { seq: 3, thread_id: "t1", at: "2026-12-20T00:00:00Z", kind: "assistant_text_delta", message_id: "m1", delta: "hi" }, ["s4"]);
  assert.deepEqual(extra, [3], "non-tool events ignore additional_subscription_ids");
  client.close();
});

test("grouped frames count as replay progress for every addressed subscription", async () => {
  const daemon = fakeDaemon();
  const { client, logs } = connect(daemon, { replayProgressMs: 400, replayCapMs: 5_000 });
  await until(() => client.status === "open", "the client to open");
  const first = daemon.sockets[0];
  const globalSeq = [];
  const threadSeq = [];
  await subscribed(client, first, { include_tool_output: false }, (event) => globalSeq.push(event.seq));
  await subscribed(client, first, { thread_id: "t1", include_tool_output: false }, (event) => threadSeq.push(event.seq));
  first.event("s1", delta(5), ["s2"]);
  assert.deepEqual(globalSeq, [5]);
  assert.deepEqual(threadSeq, [5]);

  // Reconnect: both subscriptions resume from seq 5 and enter a replay pass.
  daemon.headSeq = 5;
  first.onclose({ code: 1006 });
  await until(() => daemon.sockets.length === 2 && client.status === "open", "the client to reconnect");
  const second = daemon.sockets[1];
  await until(
    () => second.sent.filter((f) => f.method === "events.subscribe").length === 2,
    "both subscriptions to reissue",
  );
  // Let the subscribe answers and replay passes install before driving progress.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const resumeSent = second.sent.filter((f) => f.method === "events.subscribe");
  assert.deepEqual(resumeSent.map((f) => f.params.after_seq), [5, 5]);

  // Each grouped frame must reset the no-progress bound of both resumed replays.
  for (let seq = 6; seq <= 18; seq++) {
    await new Promise((resolve) => setTimeout(resolve, 40));
    second.event("s3", delta(seq), ["s4"]);
  }
  assert.equal(client.status, "open", `both replay passes kept receiving progress: ${logs.join("; ")}`);
  assert.deepEqual(logs, []);
  assert.equal(globalSeq.at(-1), 18);
  assert.equal(threadSeq.at(-1), 18);
  client.close();
});
