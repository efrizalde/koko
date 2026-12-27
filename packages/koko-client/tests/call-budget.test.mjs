// #299: a connection never has more calls in flight than the daemon allows, control calls never wait behind reads,
// and only a refusal that says "this did not start" is repeated.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isOutcomeUnknown, KokoClient, RpcCallError } from "../src/client.ts";
import {
  CONTROL_METHODS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  FEDERATED_LISTS,
  SLOW_METHODS,
  SLOW_PREFIXES,
  TURN_START_TIMEOUT_MS,
  busyDelay,
  isListRead,
  isTaskRead,
  laneFor,
  listCallKey,
  requestTimeoutFor,
} from "../src/callLanes.ts";
import { PROTOCOL_VERSION, codes } from "../src/types.ts";
import { describeProblem } from "../src/problems.ts";
import { trackClients } from "./clients.mjs";

const track = trackClients();

const wait = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
const INFO = { version: "0.24.0", protocol_version: PROTOCOL_VERSION, environment_id: "env-a", hostname: "box", os: "linux", arch: "x64", data_dir: "/d", scopes: [], started_at: "" };
const BUSY = { code: codes.CAPACITY_EXCEEDED, message: "Too many calls in flight on this connection; try again in a moment", data: { retry_after_ms: 2, problem: { kind: "conflict", subject: "busy", retryable: true, detail: "x" } } };

/** A connected client whose socket records every request and answers only when told to (or by `auto`). */
async function connected(options = {}, auto = () => undefined) {
  const sent = [];
  const socket = {
    readyState: 1,
    close() {},
    send(frame) {
      const message = JSON.parse(frame);
      sent.push(message);
      const answer = message.method === "daemon.info" ? { result: INFO } : auto(message, sent);
      if (answer) queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id: message.id, ...answer }) }));
    },
  };
  queueMicrotask(() => socket.onopen?.());
  const client = track(new KokoClient({ url: "wss://100.64.0.5:4173/ws", token: "tok" }, { createSocket: () => socket, ...options }));
  client.connect();
  await wait();
  sent.length = 0;
  const answer = (method, body) => {
    const request = sent.find((message) => message.method === method && !message.answered);
    assert.ok(request, `no pending ${method}`);
    request.answered = true;
    socket.onmessage({ data: JSON.stringify({ jsonrpc: "2.0", id: request.id, ...body }) });
  };
  return { client, socket, sent, answer };
}
const methods = (sent) => sent.map((message) => message.method);

test("cheap reads queue behind a budget below the daemon's cap and go out as answers arrive", async () => {
  const { client, sent, answer } = await connected({ callBudget: { standard: 3, slow: 2 } });
  const calls = Array.from({ length: 5 }, (_, i) => client.call("threads.get", { thread_id: `t${i}` }));
  await wait();
  assert.equal(sent.length, 3, "only the budget is in flight");
  answer("threads.get", { result: { n: 1 } });
  await wait();
  assert.equal(sent.length, 4, "an answer frees a slot for the next call, in order");
  assert.deepEqual(sent.map((m) => m.params.thread_id), ["t0", "t1", "t2", "t3"]);
  let done = false;
  void Promise.all(calls).then(() => (done = true));
  for (let turn = 0; !done && turn < 200; turn++) {
    if (sent.some((m) => !m.answered)) answer("threads.get", { result: { n: 1 } });
    await wait(2);
  }
  await Promise.all(calls);
  assert.equal(sent.length, 5);
  client.close();
});

test("slow calls cannot take the budget of cheap reads", async () => {
  const { client, sent } = await connected({ callBudget: { standard: 3, slow: 2 } });
  for (let i = 0; i < 6; i++) void client.call("git.status", { thread_id: `t${i}` }).catch(() => {});
  void client.call("tasks.items.list", {}).catch(() => {});
  void client.call("settings.get", {}).catch(() => {});
  await wait();
  assert.deepEqual(methods(sent).filter((m) => m === "git.status").length, 2);
  assert.ok(methods(sent).includes("tasks.items.list") && methods(sent).includes("settings.get"), "cheap reads are not starved");
  client.close();
});

test("task reads take the reserved part of the lane a burst cannot fill (#434)", async () => {
  const { client, sent, answer } = await connected({ callBudget: { standard: 6, slow: 6 } });
  for (let i = 0; i < 6; i++) void client.call("threads.get", { thread_id: `t${i}` }).catch(() => {});
  await wait();
  assert.equal(sent.length, 4, "other calls stop two short of the lane");
  void client.call("tasks.items.list", {}).catch(() => {});
  void client.call("tasks.items.get", { id: "task-1" }).catch(() => {});
  await wait();
  assert.deepEqual(methods(sent).slice(4), ["tasks.items.list", "tasks.items.get"], "task reads fill the reserve");
  // The lane is full now: both queue, and the queued task read takes the next reserved slot first.
  void client.call("threads.get", { thread_id: "t6" }).catch(() => {});
  void client.call("tasks.items.list", {}).catch(() => {});
  await wait();
  assert.equal(sent.length, 6, "a full lane queues task reads too");
  answer("threads.get", { result: { n: 1 } });
  await wait();
  assert.equal(methods(sent).at(-1), "tasks.items.list", "the queued task read goes before the queued thread read");
  assert.ok(!sent.some((m) => m.params.thread_id === "t6"), "the thread read still waits for a slot it may use");
  client.close();
});

test("a federated task list takes the reserved part of the slow lane (#434)", async () => {
  const { client, sent } = await connected({ callBudget: { standard: 6, slow: 6 } });
  for (let i = 0; i < 6; i++) void client.call("git.status", { thread_id: `t${i}` }).catch(() => {});
  void client.call("tasks.items.list", { machine: "all" }).catch(() => {});
  void client.call("tasks.items.list", { machine: "all" }).catch(() => {});
  await wait();
  assert.equal(methods(sent).filter((m) => m === "git.status").length, 4, "slow calls stop two short of the lane");
  assert.equal(methods(sent).filter((m) => m === "tasks.items.list").length, 2, "task reads fill the reserve");
  client.close();
});

test("control calls go out at once, even with every other lane full", async () => {
  const { client, sent } = await connected({ callBudget: { standard: 1, slow: 1 } });
  void client.call("threads.get", { thread_id: "a" }).catch(() => {});
  void client.call("threads.get", { thread_id: "b" }).catch(() => {});
  void client.call("git.status", {}).catch(() => {});
  void client.call("threads.interrupt", { thread_id: "a" }).catch(() => {});
  void client.call("approvals.respond", {}).catch(() => {});
  void client.call("threads.send", {}).catch(() => {});
  void client.call("events.unsubscribe", {}).catch(() => {});
  await wait();
  assert.deepEqual(methods(sent), ["threads.get", "git.status", "threads.interrupt", "approvals.respond", "threads.send", "events.unsubscribe"]);
  client.close();
});

test("a busy refusal is retried, and the call resolves once the daemon has room", async () => {
  let refusals = 2;
  const { client, sent } = await connected({}, (message) => (message.method === "tasks.items.list" ? (refusals-- > 0 ? { error: BUSY } : { result: { tasks: [] } }) : undefined));
  assert.deepEqual(await client.call("tasks.items.list", {}), { tasks: [] });
  assert.equal(sent.filter((m) => m.method === "tasks.items.list").length, 3);
  client.close();
});

test("the old daemon's internal 'Too many concurrent requests' is retried too", async () => {
  let refusals = 1;
  const old = { code: codes.INTERNAL_ERROR, message: "Too many concurrent requests; retry after pending requests finish" };
  const { client } = await connected({}, (message) => (message.method === "threads.list" ? (refusals-- > 0 ? { error: { ...old, data: { problem: undefined } } } : { result: { threads: [] } }) : undefined));
  assert.deepEqual(await client.call("threads.list", {}), { threads: [] });
  client.close();
});

test("a mutation is never repeated after any other failure", async () => {
  for (const failure of [{ error: { code: codes.INTERNAL_ERROR, message: "boom" } }, { error: { code: codes.PROVIDER_ERROR, message: "nope" } }]) {
    const { client, sent } = await connected({}, (message) => (message.method === "tasks.items.create" ? failure : undefined));
    await assert.rejects(client.call("tasks.items.create", { title: "x" }), RpcCallError);
    assert.equal(sent.filter((m) => m.method === "tasks.items.create").length, 1);
    client.close();
  }
});

test("a call nobody answers is not repeated", async () => {
  const { client, sent } = await connected({ requestTimeoutMs: 30 });
  await assert.rejects(client.call("tasks.items.create", { title: "x" }), /did not answer/);
  await wait(60);
  assert.equal(sent.length, 1);
  client.close();
});

test("a refusal that keeps coming ends as the busy error, after bounded attempts", async () => {
  const { client, sent } = await connected({ busyRetry: { attempts: 3 } }, (message) => (message.method === "tasks.items.list" ? { error: BUSY } : undefined));
  await assert.rejects(client.call("tasks.items.list", {}), (error) => {
    assert.ok(error instanceof RpcCallError);
    assert.equal(error.code, codes.CAPACITY_EXCEEDED);
    const view = describeProblem(error, { action: "load the tasks" });
    assert.equal(view.title, "Couldn't load the tasks");
    assert.equal(view.body, "Koko is busy with other work. Try again in a moment.");
    assert.equal(view.action?.label, "Try again");
    assert.doesNotMatch(`${view.title} ${view.body}`, /concurrent|requests|RPC/i);
    return true;
  });
  assert.equal(sent.filter((m) => m.method === "tasks.items.list").length, 3);
  client.close();
});

test("retries stay inside the call's own deadline", async () => {
  const { client, sent } = await connected({ requestTimeoutMs: 40, busyRetry: { attempts: 50 } }, (message) => (message.method === "tasks.items.list" ? { error: { ...BUSY, data: { ...BUSY.data, retry_after_ms: 30 } } } : undefined));
  await assert.rejects(client.call("tasks.items.list", {}));
  // Counted rather than timed, so a slow machine cannot fail it: a 40 ms deadline leaves room for the first try and
  // at most one repeat (the next backoff is at least 45 ms), however many attempts are allowed.
  const tries = sent.filter((m) => m.method === "tasks.items.list").length;
  assert.ok(tries >= 1 && tries <= 2, `${tries} tries inside a 40 ms deadline`);
  client.close();
});

test("a call that waits in the queue past its deadline fails without being sent", async () => {
  const { client, sent } = await connected({ callBudget: { standard: 1, slow: 1 }, requestTimeoutMs: 40 });
  // The first call holds the only slot well past the second one's deadline, so the second has to expire in the
  // queue. (With equal deadlines the first one's timeout could free the slot a millisecond before the second's.)
  const first = client.callRaw("threads.get", { thread_id: "a" }, 300).catch((e) => e);
  const second = client.call("threads.get", { thread_id: "b" }).catch((e) => e);
  const queuedError = await second;
  assert.match(queuedError.message, /did not answer/);
  // Never sent, so a plain failure: repeating it cannot double work (#497).
  assert.equal(isOutcomeUnknown(queuedError), false);
  assert.equal(sent.filter((m) => m.method === "threads.get").length, 1, "the queued call was never sent");
  const sentError = await first;
  assert.match(sentError.message, /did not answer/);
  assert.equal(isOutcomeUnknown(sentError), true, "the sent call's outcome is unknown");
  assert.equal(sent.filter((m) => m.method === "threads.get").length, 1);
  client.close();
});

test("queued calls fail with the connection when it closes", async () => {
  const { client, sent } = await connected({ callBudget: { standard: 1, slow: 1 } });
  const first = client.call("threads.get", { thread_id: "a" }).catch((e) => e);
  const queued = client.call("threads.get", { thread_id: "b" }).catch((e) => e);
  await wait();
  client.close("gone");
  const sentError = await first;
  const queuedError = await queued;
  assert.equal(sentError.message, "gone");
  assert.equal(queuedError.message, "gone");
  assert.equal(isOutcomeUnknown(sentError), true, "sent before the close");
  assert.equal(isOutcomeUnknown(queuedError), false, "queued, never sent");
  assert.equal(sent.length, 1);
});

test("a call backing off after a busy refusal fails with the connection, not on a later socket", async () => {
  const { client, sent } = await connected({ busyRetry: { windowMs: 60_000, attempts: 5 } }, (message) =>
    message.method === "tasks.items.list" ? { error: { ...BUSY, data: { ...BUSY.data, retry_after_ms: 10_000 } } } : undefined,
  );
  const call = client.call("tasks.items.list", {}).catch((e) => e);
  await wait();
  assert.equal(sent.filter((m) => m.method === "tasks.items.list").length, 1, "refused once, now backing off");
  const started = Date.now();
  client.close("gone");
  assert.equal((await call).message, "gone");
  assert.ok(Date.now() - started < 1_000, "failed at once, not when the backoff ends");
  assert.equal(sent.filter((m) => m.method === "tasks.items.list").length, 1, "never sent again");
});

test("busy delay doubles from the daemon's hint, is capped and jittered", () => {
  const mid = () => 0.5;
  assert.equal(busyDelay(0, 400, mid), 400);
  assert.equal(busyDelay(1, 400, mid), 800);
  assert.equal(busyDelay(10, 400, mid), 4000);
  assert.equal(busyDelay(0, undefined, mid), 400);
  assert.ok(busyDelay(0, 400, () => 0) >= 300 && busyDelay(0, 400, () => 1) <= 500);
});

test("lanes match the daemon's lists", () => {
  const rust = readFileSync(new URL("../../../crates/koko-daemon/src/ws_lanes.rs", import.meta.url), "utf8");
  const list = (name) => {
    const body = new RegExp(`const ${name}: &\\[&str\\] =\\s*&?\\[([\\s\\S]*?)\\];`).exec(rust)?.[1];
    assert.ok(body, `${name} not found in ws_lanes.rs`);
    return [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  };
  assert.deepEqual([...CONTROL_METHODS], list("CONTROL"));
  assert.deepEqual([...SLOW_METHODS], list("SLOW"));
  assert.deepEqual([...SLOW_PREFIXES], list("SLOW_PREFIXES"));
  assert.deepEqual([...FEDERATED_LISTS], list("FEDERATED_LISTS"));
});

test("the lane of a call follows its method and the parameters that make it slow", () => {
  assert.equal(laneFor("tasks.items.list", {}), "standard");
  assert.equal(laneFor("tasks.items.list", { machine: "all" }), "slow");
  assert.equal(laneFor("usage.limits", {}), "slow");
  assert.equal(laneFor("usage.limits", { cached: true }), "standard");
  assert.equal(laneFor("github.pr.list", {}), "slow");
  assert.equal(laneFor("providers.accounts.login.cancel", {}), "control");
  assert.equal(laneFor("threads.list", undefined), "standard");
  assert.equal(isTaskRead("tasks.items.list"), true);
  assert.equal(isTaskRead("tasks.items.get"), true);
  assert.equal(isTaskRead("tasks.items.create"), false, "a task write is not a read");
  assert.equal(isTaskRead("threads.list"), false);
});

test("turn-starting calls outwait the daemon's agent-update bound, others keep the normal timeout", () => {
  assert.ok(TURN_START_TIMEOUT_MS > 10 * 60_000, "comfortably longer than the daemon's ten-minute wait");
  for (const method of ["threads.send", "threads.steer", "threads.create"]) {
    assert.equal(requestTimeoutFor(method), TURN_START_TIMEOUT_MS, method);
    assert.equal(requestTimeoutFor(method, 30_000), TURN_START_TIMEOUT_MS, `${method} raises a shorter configured timeout`);
    assert.equal(requestTimeoutFor(method, TURN_START_TIMEOUT_MS + 60_000), TURN_START_TIMEOUT_MS + 60_000, `${method} keeps a longer configured timeout`);
  }
  assert.equal(requestTimeoutFor("threads.get"), DEFAULT_REQUEST_TIMEOUT_MS);
  assert.equal(requestTimeoutFor("threads.get", 30_000), 30_000);
  assert.equal(requestTimeoutFor("threads.interrupt"), DEFAULT_REQUEST_TIMEOUT_MS, "stopping a turn cannot wait on an update");
});

test("a send answered after the normal timeout still resolves, a read does not", async () => {
  const { client, answer } = await connected({ requestTimeoutMs: 30 });
  const send = client.call("threads.send", { thread_id: "a" });
  await assert.rejects(client.call("threads.get", { thread_id: "a" }), /did not answer/);
  answer("threads.send", { result: { ok: true } });
  assert.deepEqual(await send, { ok: true });
  client.close();
});

test("identical list reads still queued share one call, different ones do not (#434)", async () => {
  const { client, sent, answer } = await connected({ callBudget: { standard: 1, slow: 1 } });
  const blocker = client.call("threads.get", { thread_id: "a" });
  const first = client.call("threads.list", { limit: 10, archived: false });
  const second = client.call("threads.list", { archived: false, limit: 10 });
  const other = client.call("threads.list", { limit: 20 });
  await wait();
  assert.deepEqual(methods(sent), ["threads.get"], "the lists wait behind the budget");
  answer("threads.get", { result: { n: 1 } });
  await blocker;
  await wait();
  assert.equal(sent.filter((m) => m.method === "threads.list").length, 1, "the identical pair went out once");
  answer("threads.list", { result: { threads: ["t1"] } });
  assert.deepEqual(await first, { threads: ["t1"] });
  assert.deepEqual(await second, { threads: ["t1"] }, "both callers get the shared answer");
  await wait();
  assert.equal(sent.filter((m) => m.method === "threads.list").length, 2, "the different list goes out on its own");
  // A list already sent takes no new callers: this one queues and reads fresh after.
  const late = client.call("threads.list", { limit: 20 });
  answer("threads.list", { result: { threads: ["t2"] } });
  assert.deepEqual(await other, { threads: ["t2"] });
  await wait();
  assert.equal(sent.filter((m) => m.method === "threads.list").length, 3, "the late caller sent its own read");
  answer("threads.list", { result: { threads: ["t3"] } });
  assert.deepEqual(await late, { threads: ["t3"] });
  client.close();
});

test("coalesced list callers keep separate queue deadlines (#434)", async () => {
  const { client, sent, answer } = await connected({ callBudget: { standard: 1, slow: 1 } });
  const blocker = client.callRaw("threads.get", { thread_id: "a" }, 2_000);
  const short = client.callRaw("threads.list", {}, 40).catch((e) => e);
  const long = client.callRaw("threads.list", {}, 2_000);
  const shortError = await short;
  assert.match(shortError.message, /did not answer/);
  assert.equal(isOutcomeUnknown(shortError), false, "expired in the queue, never sent for that caller");
  assert.equal(sent.filter((m) => m.method === "threads.list").length, 0, "still queued for the remaining caller");
  answer("threads.get", { result: { n: 1 } });
  await blocker;
  await wait();
  assert.equal(sent.filter((m) => m.method === "threads.list").length, 1, "the shared call outlived the short deadline");
  answer("threads.list", { result: { threads: [] } });
  assert.deepEqual(await long, { threads: [] });
  client.close();
});

test("a coalesced list whose callers all expire in the queue is never sent (#434)", async () => {
  const { client, sent, answer } = await connected({ callBudget: { standard: 1, slow: 1 } });
  const blocker = client.callRaw("threads.get", { thread_id: "a" }, 2_000);
  const first = client.callRaw("threads.list", {}, 40).catch((e) => e);
  const second = client.callRaw("threads.list", {}, 80).catch((e) => e);
  assert.match((await first).message, /did not answer/);
  assert.match((await second).message, /did not answer/);
  answer("threads.get", { result: { n: 1 } });
  await blocker;
  await wait();
  assert.equal(sent.filter((m) => m.method === "threads.list").length, 0, "nobody was left waiting, so nothing was sent");
  client.close();
});

test("a coalesced list nobody waits for is not sent when its timers fire before the clock reaches the deadline (#434)", async (t) => {
  const { client, sent, answer } = await connected({ callBudget: { standard: 1, slow: 1 } });
  const now = Date.now;
  let lag = 0;
  t.mock.method(Date, "now", () => now() - lag);
  const blocker = client.callRaw("threads.get", { thread_id: "a" }, 2_000);
  const only = client.callRaw("threads.list", {}, 40).catch((e) => e);
  lag = 1_000;
  assert.match((await only).message, /did not answer/);
  answer("threads.get", { result: { n: 1 } });
  await blocker;
  await wait();
  assert.equal(sent.filter((m) => m.method === "threads.list").length, 0, "nobody was left waiting, so nothing was sent");
  client.close();
});

test("list call identity ignores key order and undefined, and only plain JSON coalesces (#434)", () => {
  assert.equal(listCallKey("threads.list", { a: 1, b: { c: [1, 2] } }), listCallKey("threads.list", { b: { c: [1, 2] }, a: 1, d: undefined }));
  assert.notEqual(listCallKey("threads.list", { a: [1, 2] }), listCallKey("threads.list", { a: [2, 1] }), "array order is part of the request");
  assert.notEqual(listCallKey("threads.list", {}), listCallKey("notes.list", {}));
  assert.equal(listCallKey("threads.list", { fn: () => 1 }), undefined);
  const cycle = {};
  cycle.self = cycle;
  assert.equal(listCallKey("threads.list", cycle), undefined);
  assert.equal(isListRead("threads.list"), true);
  assert.equal(isListRead("tasks.items.list"), true);
  assert.equal(isListRead("approvals.list"), false, "a control call never queues, so it never coalesces");
  assert.equal(isListRead("tasks.items.create"), false);
});
