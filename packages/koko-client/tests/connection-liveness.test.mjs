// #533: a connection delivering frames is alive. A heartbeat reply queued behind replay
// frames must not close the socket, a replay is bounded by its own progress and an overall
// cap, other traffic never extends a stuck replay, and a stalled client probes instead of
// failing on the timer gap alone. The fake daemon can hold a reply while delivering frames.
import test from "node:test";
import assert from "node:assert/strict";
import { KokoClient } from "../src/client.ts";
import { PROTOCOL_VERSION } from "../src/types.ts";
import { trackClients, until } from "./clients.mjs";

const track = trackClients();
const INFO = { protocol_version: PROTOCOL_VERSION, environment_id: "env" };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A daemon whose first `daemon.info` answers (the open handshake) and whose later probes are
 * held while `holdProbes` is set, so a test can deliver frames with the reply still queued.
 * Subscribes answer at once with `s1`, `s2`, ... and `replay_ready`, then the test drives
 * the replay frames itself.
 */
function fakeDaemon() {
  const sockets = [];
  let probes = 0;
  let subs = 0;
  const daemon = {
    sockets,
    holdProbes: true,
    hold: new Set(),
    createSocket() {
      const socket = {
        readyState: 1,
        sent: [],
        closeCalls: 0,
        close() {
          socket.closeCalls++;
        },
        send(text) {
          const frame = JSON.parse(text);
          socket.sent.push(frame);
          const reply = (result) =>
            queueMicrotask(() =>
              socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) }),
            );
          if (frame.method === "daemon.info") {
            probes++;
            if (probes === 1 || !daemon.holdProbes) reply(INFO);
            // Otherwise the reply stays queued behind whatever frames the test delivers.
          } else if (frame.method === "events.subscribe") {
            subs++;
            reply({ subscription_id: `s${subs}`, head_seq: 1000, replay_ready: true });
          } else if (!daemon.hold.has(frame.method)) reply({});
        },
        notify(method, params) {
          socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", method, params }) });
        },
        event(subscriptionId, seq) {
          socket.notify("event", { subscription_id: subscriptionId, event: { seq, thread_id: "t1", kind: "x" } });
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
  const statuses = [];
  const client = track(
    new KokoClient(
      { url: "ws://127.0.0.1:1/ws", token: "t" },
      { createSocket: daemon.createSocket, heartbeatMs: 60_000, log: (m) => logs.push(m), ...options },
    ),
  );
  client.onStatus((status) => statuses.push(status));
  return { client, logs, statuses };
}

async function opened(client, daemon) {
  client.connect();
  await until(() => client.status === "open", "the client to open");
  return daemon.sockets[0];
}

test("a heartbeat reply held behind arriving frames does not close the socket", async () => {
  const daemon = fakeDaemon();
  const { client, logs, statuses } = connect(daemon, { probeTimeoutMs: 40 });
  const socket = await opened(client, daemon);
  const probe = client.checkConnection();
  await until(() => socket.sent.filter((f) => f.method === "daemon.info").length === 2, "the probe to be sent");
  // Replay frames keep arriving while the probe reply stays queued past its timeout.
  for (let seq = 1; seq <= 5; seq++) {
    socket.event("s1", seq);
    await wait(15);
  }
  await probe;
  assert.equal(client.status, "open");
  assert.equal(socket.closeCalls, 0);
  assert.equal(statuses.includes("reconnecting"), false);
  assert.deepEqual(logs, []);
  client.close();
});

test("a truly silent socket still fails within the probe bound, and the log names it", async () => {
  const daemon = fakeDaemon();
  const { client, logs, statuses } = connect(daemon, { probeTimeoutMs: 40 });
  await opened(client, daemon);
  const started = Date.now();
  await client.checkConnection();
  assert.ok(Date.now() - started < 1_000, "silence fails promptly, not at some later bound");
  assert.equal(statuses.includes("reconnecting"), true);
  assert.match(logs.join("\n"), /heartbeat silence bound fired after \d+ms with 0 frames received/);
  client.close();
});

test("a replay delivering its own frames passes the no-progress bound but is cut at the overall cap", async () => {
  const daemon = fakeDaemon();
  const { client, logs, statuses } = connect(daemon, { replayProgressMs: 80, replayCapMs: 400 });
  const socket = await opened(client, daemon);
  const seen = [];
  client.subscribeEvents({ thread_id: "t1", after_seq: 0 }, (event) => seen.push(event.seq));
  await until(() => socket.sent.some((f) => f.method === "events.subscribe"), "the subscribe");
  await wait(10); // the answer lands and the replay pass starts
  let seq = 0;
  const feed = setInterval(() => socket.event("s1", ++seq), 20);
  try {
    // Well past the 80ms no-progress bound, its own frames keep the replay alive.
    await until(() => seen.length >= 6, "six replay frames");
    assert.equal(client.status, "open");
    assert.equal(statuses.includes("reconnecting"), false);
    // The overall cap still cuts it, and the log says which bound fired and with what traffic.
    await until(() => statuses.includes("reconnecting"), "the overall cap to fire");
    assert.match(logs.join("\n"), /replay overall cap bound fired after \d+ms \(\d+ms without progress\) with \d+ replay frames received/);
  } finally {
    clearInterval(feed);
  }
  client.close();
});

test("traffic for other subscriptions does not extend a stuck replay", async () => {
  const daemon = fakeDaemon();
  const { client, logs, statuses } = connect(daemon, { replayProgressMs: 80, replayCapMs: 60_000 });
  const socket = await opened(client, daemon);
  client.subscribeEvents({ thread_id: "t1", after_seq: 0 }, () => {});
  client.subscribeEvents({ thread_id: "t2", after_seq: 0 }, () => {});
  await until(
    () => socket.sent.filter((f) => f.method === "events.subscribe").length === 2,
    "both subscribes",
  );
  await wait(10);
  // s2 delivers steadily and heartbeats would count as liveness, but s1 never progresses.
  let seq = 0;
  const feed = setInterval(() => socket.event("s2", ++seq), 15);
  try {
    await until(() => statuses.includes("reconnecting"), "the no-progress bound to fire");
    assert.ok(seq >= 1, "other traffic was arriving while the stuck replay was cut");
    assert.match(logs.join("\n"), /replay no-progress bound fired after \d+ms/);
  } finally {
    clearInterval(feed);
  }
  client.close();
});

test("a replay that reaches events.ready ends its pass and is not cut later", async () => {
  const daemon = fakeDaemon();
  const { client, logs, statuses } = connect(daemon, { replayProgressMs: 60, replayCapMs: 150 });
  const socket = await opened(client, daemon);
  let ready = false;
  client.subscribeEvents({ thread_id: "t1", after_seq: 0 }, () => {}, undefined, () => { ready = true; });
  await until(() => socket.sent.some((f) => f.method === "events.subscribe"), "the subscribe");
  await wait(10);
  socket.event("s1", 1);
  socket.notify("events.ready", { subscription_id: "s1", head_seq: 1000 });
  await until(() => ready, "events.ready");
  await wait(230); // past both bounds: a finished pass must not fire
  assert.equal(client.status, "open");
  assert.equal(statuses.includes("reconnecting"), false);
  assert.deepEqual(logs, []);
  client.close();
});

test("a heartbeat tick far late is a client stall: it probes, and queued frames keep the link", async () => {
  const daemon = fakeDaemon();
  let now = 1_000_000;
  const { client, logs, statuses } = connect(daemon, {
    heartbeatMs: 400,
    probeTimeoutMs: 100,
    now: () => now,
  });
  const socket = await opened(client, daemon);
  now += 60_000; // the main thread was stalled for a minute; the tick arrives far late
  await until(
    () => socket.sent.filter((f) => f.method === "daemon.info").length === 2,
    "the stall probe to be sent at once",
  );
  assert.match(logs.join("\n"), /heartbeat tick arrived \d+ms late, treating the gap as a client stall/);
  // Frames queued during the stall arrive after the probe; its held reply must not kill it.
  socket.event("s1", 1);
  await wait(160); // past the probe timeout
  assert.equal(client.status, "open");
  assert.equal(statuses.includes("reconnecting"), false);
  client.close();
});

test("a heartbeat tick far late after sleep routes to the resume probe and retries at once", async () => {
  const daemon = fakeDaemon();
  let now = 1_000_000;
  const { client, logs, statuses } = connect(daemon, {
    heartbeatMs: 50,
    probeTimeoutMs: 120,
    now: () => now,
  });
  const socket = await opened(client, daemon);
  now += 60_000; // the machine slept; the tick arrives far late and the socket is silently dead
  await until(
    () => socket.sent.filter((f) => f.method === "daemon.info").length === 2,
    "the wake probe to be sent at once",
  );
  await until(() => statuses.includes("reconnecting"), "silence to reconnect at the resume bound");
  assert.match(logs.join("\n"), /resume silence bound fired/);
  await until(() => daemon.sockets.length === 2, "the retry to start with no backoff wait");
  client.close();
});

test("a probe timeout that fires far late lets queued frames answer before judging silence", async () => {
  const daemon = fakeDaemon();
  let now = 1_000_000;
  const { client, statuses } = connect(daemon, { probeTimeoutMs: 40, now: () => now });
  const socket = await opened(client, daemon);
  const probe = client.checkConnection();
  await until(() => socket.sent.filter((f) => f.method === "daemon.info").length === 2, "the probe");
  now += 60_000; // stalled while the probe was out; its timeout will fire far late
  // A frame queued during the stall is delivered just after the timeout fires.
  setTimeout(() => socket.event("s1", 1), 50);
  await probe;
  assert.equal(client.status, "open");
  assert.equal(statuses.includes("reconnecting"), false);
  client.close();
});

test("a stall followed by silence still fails promptly", async () => {
  const daemon = fakeDaemon();
  let now = 1_000_000;
  const { client, logs, statuses } = connect(daemon, { probeTimeoutMs: 40, now: () => now });
  await opened(client, daemon);
  const probe = client.checkConnection();
  now += 60_000;
  const started = Date.now();
  await probe;
  assert.ok(Date.now() - started < 1_000, "the grace after a stall is short");
  assert.equal(statuses.includes("reconnecting"), true);
  assert.match(logs.join("\n"), /heartbeat silence bound fired/);
  client.close();
});

test("a live-only subscription expects no replay, so no progress bound cuts its queued ready", async () => {
  const daemon = fakeDaemon();
  const { client, logs, statuses } = connect(daemon, { replayProgressMs: 60, replayCapMs: 150 });
  const socket = await opened(client, daemon);
  client.subscribeEvents({ thread_id: "t1" }, () => {});
  await until(() => socket.sent.some((f) => f.method === "events.subscribe"), "the subscribe");
  await wait(230); // past both bounds, with events.ready still queued behind other traffic
  assert.equal(client.status, "open");
  assert.equal(statuses.includes("reconnecting"), false);
  assert.deepEqual(logs, []);
  client.close();
});

test("a fast replay does not arm one timer per frame", async () => {
  const daemon = fakeDaemon();
  const { client } = connect(daemon, { replayProgressMs: 500, replayCapMs: 60_000 });
  const socket = await opened(client, daemon);
  const seen = [];
  let subscribed = 0;
  client.subscribeEvents({ thread_id: "t1", after_seq: 0 }, (event) => seen.push(event.seq), () => subscribed++);
  await until(() => subscribed === 1, "the subscribe answer");
  const realSetTimeout = globalThis.setTimeout;
  let armed = 0;
  globalThis.setTimeout = (...args) => {
    armed++;
    return realSetTimeout(...args);
  };
  try {
    for (let seq = 1; seq <= 1_000; seq++) socket.event("s1", seq);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.equal(seen.length, 1_000);
  assert.ok(armed <= 1, `feeding 1,000 replay frames armed ${armed} timers`);
  assert.equal(client.status, "open");
  client.close();
});

test("a burst of lagged notifications reissues one subscription", async () => {
  const daemon = fakeDaemon();
  const { client, statuses } = connect(daemon);
  const socket = await opened(client, daemon);
  let subscribed = 0;
  client.subscribeEvents({ thread_id: "t1" }, () => {}, () => subscribed++);
  await until(() => subscribed === 1, "the subscribe answer");
  const before = socket.sent.length;
  for (let i = 0; i < 50; i++) socket.notify("events.lagged", {});
  await until(() => subscribed === 2, "the resubscribe answer");
  const sent = socket.sent.slice(before);
  assert.equal(sent.filter((f) => f.method === "events.subscribe").length, 1);
  assert.equal(sent.filter((f) => f.method === "events.unsubscribe").length, 1);
  assert.equal(client.status, "open");
  assert.equal(statuses.includes("reconnecting"), false);
  client.close();
});

test("a lag notice naming one subscription resyncs only that one (#860)", async () => {
  const daemon = fakeDaemon();
  const { client } = connect(daemon);
  const socket = await opened(client, daemon);
  let first = 0;
  let second = 0;
  client.subscribeEvents({ thread_id: "t1" }, () => {}, () => first++);
  await until(() => first === 1, "the first subscribe answer");
  client.subscribeEvents({ thread_id: "t2" }, () => {}, () => second++);
  await until(() => second === 1, "the second subscribe answer");
  const before = socket.sent.length;
  socket.notify("events.lagged", { dropped: 1, subscription_id: "s2" });
  socket.notify("events.lagged", { dropped: 1, subscription_id: "gone" });
  await until(() => second === 2, "the named subscription resubscribes");
  const sent = socket.sent.slice(before);
  const subscribes = sent.filter((f) => f.method === "events.subscribe");
  assert.deepEqual(subscribes.map((f) => f.params.thread_id), ["t2"]);
  assert.deepEqual(sent.filter((f) => f.method === "events.unsubscribe").map((f) => f.params.subscription_id), ["s2"]);
  assert.equal(first, 1);
  client.close();
});

test("a lag warning during subscribe retries once from the acknowledged cursor", async () => {
  const daemon = fakeDaemon();
  const { client } = connect(daemon);
  const socket = await opened(client, daemon);
  let subscribed = 0;
  client.subscribeEvents({ thread_id: "t1" }, () => {}, () => subscribed++);
  for (let i = 0; i < 50; i++) socket.notify("events.lagged", {});
  await until(() => subscribed === 2, "the recovery subscribe answer");
  const requests = socket.sent.filter((f) => f.method === "events.subscribe");
  assert.deepEqual(requests.map((f) => f.params.after_seq), [undefined, 1000]);
  client.close();
});

test("short-lived successful handshakes keep backing off until the connection stabilizes", async (t) => {
  const daemon = fakeDaemon();
  daemon.holdProbes = false;
  let now = 0;
  const { client } = connect(daemon, { now: () => now });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    client.connect();
    await new Promise(setImmediate);
    for (let i = 0; i < 3; i++) {
      daemon.sockets.at(-1).onclose({ code: 1006 });
      // A network change can force an immediate retry despite the scheduled delay.
      await client.checkConnection();
      await new Promise(setImmediate);
      assert.equal(client.status, "open");
    }
    daemon.sockets.at(-1).onclose({ code: 1006 });
    t.mock.timers.tick(1000);
    assert.equal(daemon.sockets.length, 4);
    t.mock.timers.tick(3000);
    await new Promise(setImmediate);
    assert.equal(client.status, "open");
    now += 60_000;
    daemon.sockets.at(-1).onclose({ code: 1006 });
    t.mock.timers.tick(500);
    assert.equal(daemon.sockets.length, 6);
  } finally {
    client.close();
  }
});

test("a resume probe bounds a silent open socket at a few seconds and retries at once", async (t) => {
  const daemon = fakeDaemon();
  const { client, logs, statuses } = connect(daemon, { probeTimeoutMs: 60_000 });
  const socket = await opened(client, daemon);
  // Date is mocked too: the probe deadline is read from the real clock, so a
  // slow runner would shrink the 3s timer below the 2_999 tick and fire early.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  try {
    const probe = client.checkConnection("resume");
    await new Promise(setImmediate);
    assert.equal(socket.sent.filter((f) => f.method === "daemon.info").length, 2, "the resume probe is sent");
    t.mock.timers.tick(2_999);
    await new Promise(setImmediate);
    assert.equal(client.status, "open", "still inside the resume bound");
    t.mock.timers.tick(1);
    await probe;
    assert.equal(statuses.includes("reconnecting"), true);
    assert.match(logs.join("\n"), /resume silence bound fired/);
    // The retry is immediate: a new socket without waiting out any backoff timer.
    await new Promise(setImmediate);
    assert.equal(daemon.sockets.length, 2);
  } finally {
    client.close();
  }
});

test("a resume keeps a socket attempt that only just began and restarts a suspended one", async () => {
  const sockets = [];
  let now = 1_000_000;
  const client = track(
    new KokoClient(
      { url: "ws://127.0.0.1:1/ws", token: "t" },
      {
        heartbeatMs: 60_000,
        now: () => now,
        // Sockets that never open: the attempt hangs, as one suspended in the background would.
        createSocket: () => {
          const socket = { readyState: 0, closeCalls: 0, close() { socket.closeCalls++; }, send() {} };
          sockets.push(socket);
          return socket;
        },
      },
    ),
  );
  client.connect();
  await until(() => sockets.length === 1, "the first attempt");
  now += 1_000;
  await client.checkConnection("resume");
  assert.equal(sockets.length, 1, "a fresh attempt may still finish");
  assert.equal(sockets[0].closeCalls, 0);
  now += 2_000;
  await client.checkConnection("resume");
  await until(() => sockets.length === 2, "the suspended attempt to restart at once");
  assert.equal(sockets[0].closeCalls, 1, "the suspended socket is dropped");
  client.close();
});

test("a standard call with no first response probes at once instead of waiting for the heartbeat", async () => {
  const daemon = fakeDaemon();
  daemon.hold.add("projects.list");
  const { client, logs, statuses } = connect(daemon, { firstResponseMs: 40, probeTimeoutMs: 40 });
  const socket = await opened(client, daemon);
  const call = client.callRaw("projects.list", {}, 5_000);
  const settled = assert.rejects(call);
  // The heartbeat is a minute away: only the stall watch can send this probe, and the
  // silent socket then fails the probe and reconnects.
  await until(() => statuses.includes("reconnecting"), "the stall probe to fail and reconnect");
  assert.ok(socket.sent.filter((f) => f.method === "daemon.info").length >= 2);
  assert.match(logs.join("\n"), /first response stall bound fired after 40ms with 0 frames received since projects\.list was sent/);
  await settled;
  client.close();
});

test("a slow call whose transfer started keeps its original timeout and never probes", async () => {
  const daemon = fakeDaemon();
  daemon.hold.add("git.status");
  const { client, logs } = connect(daemon, { firstResponseMs: 40, probeTimeoutMs: 40 });
  const socket = await opened(client, daemon);
  const call = client.callRaw("git.status", {}, 5_000);
  await until(() => socket.sent.some((f) => f.method === "git.status"), "the slow call to be sent");
  // Frames arrive while the answer is still coming: the transfer has started.
  socket.notify("settings.changed", {});
  await wait(120);
  assert.equal(socket.sent.filter((f) => f.method === "daemon.info").length, 1, "no stall probe");
  assert.equal(client.status, "open");
  assert.deepEqual(logs, []);
  const frame = socket.sent.find((f) => f.method === "git.status");
  socket.onmessage({ data: JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { clean: true } }) });
  assert.deepEqual(await call, { clean: true });
  client.close();
});

test("a held control call arms no first response watch", async () => {
  const daemon = fakeDaemon();
  daemon.hold.add("approvals.list");
  const { client, logs } = connect(daemon, { firstResponseMs: 40, probeTimeoutMs: 40 });
  const socket = await opened(client, daemon);
  const call = client.callRaw("approvals.list", {}, 5_000);
  await wait(120);
  assert.equal(socket.sent.filter((f) => f.method === "daemon.info").length, 1, "no stall probe");
  assert.equal(client.status, "open");
  assert.deepEqual(logs, []);
  const frame = socket.sent.find((f) => f.method === "approvals.list");
  socket.onmessage({ data: JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: [] }) });
  assert.deepEqual(await call, []);
  client.close();
});
