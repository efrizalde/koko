import test from "node:test";
import assert from "node:assert/strict";
import { backgroundThreads, createLinger, createPrefetchQueue, likelyThreads, LIKELY_THREADS } from "../src/threadWarmth.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("prefetch fetches only the top rows, two at a time, skipping known ones", async () => {
  const started = [];
  const finish = new Map();
  const queue = createPrefetchQueue({
    run: (id) => {
      started.push(id);
      return new Promise((resolve) => finish.set(id, resolve));
    },
    skip: (id) => id === "cached",
    limit: 4,
  });
  queue.want(["a", "cached", "b", "c", "d", "e", "f"]);
  assert.deepEqual(started, ["a", "b"]);
  finish.get("a")();
  await tick();
  assert.deepEqual(started, ["a", "b", "c"]);
  finish.get("b")();
  finish.get("c")();
  await tick();
  await tick();
  assert.deepEqual(started, ["a", "b", "c", "d"], "e and f are past the limit");
  finish.get("d")();
  await tick();
  queue.want(["a", "b", "e"]);
  assert.deepEqual(started.slice(4), ["e"], "fetched rows are not fetched again");
});

test("hover puts a row first", async () => {
  const started = [];
  const queue = createPrefetchQueue({ run: (id) => (started.push(id), new Promise(() => {})), concurrency: 1 });
  queue.want(["a", "b", "c"]);
  queue.bump("c");
  assert.deepEqual(started, ["a"]);
  queue.dispose();
});

test("a closed thread lingers, then expires; reopening keeps it", () => {
  const timers = new Map();
  let next = 1;
  const fake = {
    setTimeout: (fn) => (timers.set(next, fn), next++),
    clearTimeout: (id) => timers.delete(id),
  };
  const expired = [];
  const linger = createLinger({ expire: (id) => expired.push(id), timers: fake, max: 2 });
  linger.release("a");
  assert.equal(linger.hold("a"), true);
  assert.equal(timers.size, 0);
  linger.release("a");
  linger.release("b");
  linger.release("c");
  assert.deepEqual(expired, ["a"], "past max, the oldest release goes");
  for (const fn of [...timers.values()]) fn();
  assert.deepEqual(expired, ["a", "b", "c"]);
  assert.equal(linger.has("b"), false);
});

test("background subscriptions keep the eight most recently viewed running threads", () => {
  const recent = Array.from({ length: 12 }, (_, n) => `t${n}`);
  const running = new Set(["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9", "t10"]);
  assert.deepEqual(backgroundThreads(recent, running), ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"]);
});

test("likely threads order needs-you, running, then last opened, capped at four", () => {
  assert.equal(LIKELY_THREADS, 4);
  const threads = ["r1", "n1", "idle", "n2", "r2", "r3", "last"].map((id) => ({ id, status: "idle" }));
  assert.deepEqual(
    likelyThreads({
      threads,
      needsYou: new Set(["n1", "n2", "r1"]),
      running: new Set(["r1", "r2", "r3"]),
      lastOpened: "last",
      saved: ["idle"],
    }),
    ["r1", "n1", "n2", "r2"],
    "list order holds inside a tier, a thread in both counts as needs-you, and the cap cuts the rest",
  );
  assert.deepEqual(
    likelyThreads({ threads, needsYou: new Set(["n1"]), running: new Set(["r1"]), lastOpened: "last", saved: ["idle", "r2"] }),
    ["n1", "r1", "last"],
    "saved copies stand in only when no last-opened thread could be added",
  );
});

test("likely threads fall back to the most recently used saved copies", () => {
  const threads = ["a", "b", "c", "d", "e"].map((id) => ({ id, status: "idle" }));
  assert.deepEqual(likelyThreads({ threads, saved: ["c", "a", "e", "b", "d"] }), ["c", "a", "e", "b"]);
  assert.deepEqual(
    likelyThreads({ threads, current: ["c"], lastOpened: "c", saved: ["c", "a", "e"] }),
    ["a", "e"],
    "the open thread is skipped, so saved copies fill in for it",
  );
  assert.deepEqual(
    likelyThreads({ threads, needsYou: new Set(["a"]), lastOpened: "a", saved: ["b", "c"] }),
    ["a", "b", "c"],
    "a last-opened thread already counted adds nothing, so saved copies fill in",
  );
  assert.deepEqual(likelyThreads({ threads, lastOpened: "gone", saved: ["gone", "b"] }), ["b"], "unlisted threads never qualify");
});

test("likely threads skip archived, child, current, and away-machine threads", () => {
  const threads = [
    { id: "archived", status: "archived" },
    { id: "child", status: "running", parent_thread_id: "parent" },
    { id: "sub", status: "running", subagent: {} },
    { id: "delegated", status: "running", delegation: {} },
    { id: "away", status: "awaiting-approval" },
    { id: "open", status: "awaiting-approval" },
    { id: "waiting", status: "awaiting-approval" },
    { id: "working", status: "running" },
  ];
  assert.deepEqual(
    likelyThreads({
      threads,
      needsYou: new Set(["archived", "away", "open", "waiting"]),
      running: new Set(["child", "sub", "delegated", "working"]),
      current: new Set(["open"]),
      away: new Set(["away"]),
      lastOpened: "archived",
      saved: ["child", "away", "working"],
    }),
    ["waiting", "working"],
  );
});

test("a scroll pressing row after row stays inside the queue bounds", async () => {
  const started = [];
  const finish = new Map();
  const queue = createPrefetchQueue({
    run: (id) => {
      started.push(id);
      return new Promise((resolve) => finish.set(id, resolve));
    },
    limit: 10,
  });
  for (let n = 0; n < 30; n++) queue.bump(`t${n}`);
  assert.deepEqual(started, ["t0", "t1"], "two at a time however many rows the finger touches");
  // The wish list keeps only its bound: the last rows pressed, newest first.
  for (const resolve of [...finish.values()]) resolve();
  await tick();
  assert.deepEqual(started.slice(2), ["t29", "t28"]);
  queue.dispose();
});

test("invalidating a prefetch in flight fetches it again instead of marking it done", async () => {
  const started = [];
  const finish = [];
  const queue = createPrefetchQueue({
    run: (id) => {
      started.push(id);
      return new Promise((resolve) => finish.push(resolve));
    },
    concurrency: 1,
  });
  queue.want(["a"]);
  // The thread changed while its first page was being fetched, and the list
  // still wants it: the landing fetch read the old data, so it runs again
  // ahead of the next row and only then counts as done.
  queue.invalidate("a");
  queue.want(["a", "b"]);
  finish[0]();
  await tick();
  assert.deepEqual(started, ["a", "a"]);
  assert.equal(queue.done.has("a"), false);
  finish[1]();
  await tick();
  assert.deepEqual(started, ["a", "a", "b"]);
  assert.equal(queue.done.has("a"), true);
  // Invalidated in flight with no new wish: not done, so the next wish refetches.
  queue.invalidate("b");
  finish[2]();
  await tick();
  assert.equal(queue.done.has("b"), false);
  queue.want(["b"]);
  assert.deepEqual(started, ["a", "a", "b", "b"]);
  queue.dispose();
});

test("a stale prefetch wanted again is fetched once more even when the stale fetch fails", async () => {
  let calls = 0;
  let rejectFirst;
  const queue = createPrefetchQueue({
    run: () => {
      calls += 1;
      if (calls === 1) return new Promise((_resolve, reject) => { rejectFirst = reject; });
      return Promise.resolve();
    },
  });
  queue.want(["a"]);
  assert.equal(calls, 1);
  // The data changed mid-fetch and the thread is wanted again, so one more
  // fetch is owed when the stale one lands, however it lands.
  queue.invalidate("a");
  queue.want(["a"]);
  rejectFirst(new Error("offline"));
  await tick();
  assert.equal(calls, 2);
  assert.equal(queue.done.has("a"), true);
});

test("a plain failed prefetch waits for a later want instead of retrying itself", async () => {
  let calls = 0;
  const queue = createPrefetchQueue({
    run: () => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error("offline")) : Promise.resolve();
    },
  });
  queue.want(["a"]);
  await tick();
  assert.equal(calls, 1);
  assert.equal(queue.done.has("a"), false);
  queue.want(["a"]);
  await tick();
  assert.equal(calls, 2);
  assert.equal(queue.done.has("a"), true);
});
