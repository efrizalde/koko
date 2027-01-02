import assert from "node:assert/strict";
import test from "node:test";
import {
  AttachmentUploadQueue,
  parseUploads,
  planStagedSweep,
  serializeUploads,
} from "../src/state/attachmentUploadsModel.ts";
import { ImageDownloadQueue } from "../src/state/imageDownloadsModel.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("uploads pre-upload with a bounded concurrency and send adopts them in pick order", async () => {
  const gates = new Map();
  let active = 0, peak = 0;
  const cleaned = [];
  const queue = new AttachmentUploadQueue({
    concurrency: 2,
    run: async (entry) => {
      active++; peak = Math.max(peak, active);
      const gate = deferred(); gates.set(entry.id, gate);
      const result = await gate.promise;
      active--;
      return result;
    },
    cleanup: (entry, reason) => cleaned.push(`${entry.id}:${reason}`),
  });
  for (const id of ["a", "b", "c", "d"]) queue.add(id, { name: id });
  await tick();
  assert.equal(peak, 2);
  assert.deepEqual(queue.entries().map((e) => e.state), ["uploading", "uploading", "queued", "queued"]);

  // Send during pre-upload adopts the same transfers; nothing restarts.
  const adopted = queue.adopt();
  gates.get("b").resolve("B"); await tick();
  assert.deepEqual(queue.entries().map((e) => e.state), ["uploading", "done", "uploading", "queued"]);
  gates.get("a").resolve("A"); await tick();
  gates.get("c").resolve("C"); await tick();
  gates.get("d").resolve("D");
  assert.deepEqual(await adopted, ["A", "B", "C", "D"]);
  assert.equal(peak, 2);
  assert.deepEqual(cleaned.sort(), ["a:done", "b:done", "c:done", "d:done"]);
  queue.forgetDone();
  assert.deepEqual(queue.entries(), []);
  assert.equal(cleaned.length, 4, "forgetting after send does not clean twice");
});

test("a failed file keeps its staged copy and retries alone; completed files never re-upload", async () => {
  const runs = [];
  const cleaned = [];
  const queue = new AttachmentUploadQueue({
    concurrency: 3,
    run: async (entry) => {
      runs.push(entry.id);
      if (entry.id === "bad" && entry.attempts === 1) throw new Error("Unable to attach this file. Check your connection and try again.");
      return entry.id.toUpperCase();
    },
    cleanup: (entry, reason) => cleaned.push(`${entry.id}:${reason}`),
  });
  queue.add("good", {}); queue.add("bad", {});
  await tick(); await tick();
  assert.deepEqual(queue.entries().map((e) => e.state), ["done", "failed"]);
  assert.deepEqual(cleaned, ["good:done"], "the failed file's local copy is kept");
  await assert.rejects(queue.adopt(), /Unable to attach/);

  assert.equal(queue.retry("good"), false, "a completed file does not retry");
  assert.equal(queue.retry("bad"), true);
  assert.deepEqual(await queue.adopt(), ["GOOD", "BAD"]);
  assert.deepEqual(runs, ["good", "bad", "bad"]);
  assert.deepEqual(cleaned, ["good:done", "bad:done"]);
});

test("cancelling intercepts queued files, aborts in-flight ones, discards late replies, cleans once", async () => {
  const gates = new Map();
  const cleaned = [];
  const queue = new AttachmentUploadQueue({
    concurrency: 1,
    run: async (entry, signal) => {
      const gate = deferred(); gates.set(entry.id, { gate, signal });
      return gate.promise;
    },
    cleanup: (entry, reason) => cleaned.push(`${entry.id}:${reason}`),
  });
  queue.add("first", {}); queue.add("queued", {});
  await tick();
  assert.equal(queue.cancel("queued"), true);
  assert.equal(gates.has("queued"), false, "a queued file never starts");
  const adopted = queue.adopt();
  assert.equal(queue.cancel("first"), true);
  assert.equal(gates.get("first").signal.aborted, true);
  await assert.rejects(adopted, /cancelled/i);
  gates.get("first").gate.resolve("late");
  await tick();
  assert.deepEqual(queue.entries(), [], "the late reply is discarded");
  assert.deepEqual(cleaned.sort(), ["first:cancelled", "queued:cancelled"]);
  assert.equal(queue.cancel("first"), false);
  assert.equal(cleaned.length, 2, "cleanup is exactly once");
});

test("backgrounding: queued files keep starting; an interrupted file requeues and resumes on return", async () => {
  const gates = [];
  const queue = new AttachmentUploadQueue({
    concurrency: 1,
    run: async (entry) => {
      const gate = deferred(); gates.push({ id: entry.id, gate });
      return gate.promise;
    },
  });
  queue.add("a", {}); queue.add("b", {});
  await tick();
  queue.setBackgrounded(true);
  gates[0].gate.reject(new Error("suspended"));
  await tick(); await tick();
  assert.deepEqual(queue.entries().map((e) => e.state), ["queued", "uploading"], "no failure is reported for a background interruption, and the queued file starts without waiting for the foreground");
  assert.equal(gates.length, 2, "the queued file starts while backgrounded");
  assert.equal(gates[1].id, "b");
  gates[1].gate.resolve("B"); await tick(); await tick();
  assert.deepEqual(queue.entries().map((e) => e.state), ["queued", "done"], "the interrupted file alone waits; it never hot-retries against a suspended app");
  assert.equal(gates.length, 2, "the interrupted file does not restart while backgrounded");
  queue.setBackgrounded(false);
  await tick();
  assert.equal(gates.length, 3, "the interrupted file resumes on return");
  assert.equal(gates[2].id, "a");
  gates[2].gate.resolve("A");
  assert.deepEqual(await queue.adopt(), ["A", "B"]);
});

test("a send adopted while backgrounded delivers without reopening the app", async () => {
  const queue = new AttachmentUploadQueue({
    concurrency: 1,
    run: async (entry) => entry.id.toUpperCase(),
  });
  queue.setBackgrounded(true);
  queue.add("a", {}); queue.add("b", {});
  assert.deepEqual(await queue.adopt(), ["A", "B"], "backgrounding alone does not pause delivery while the link is online");
});

test("the manifest restores done files without re-upload and resumes interrupted ones", async () => {
  const runs = [];
  const queue = new AttachmentUploadQueue({
    run: async (entry) => { runs.push(entry.id); return entry.id.toUpperCase(); },
  });
  const manifest = parseUploads(
    [
      { id: "done", meta: { name: "done.png" }, state: "done", result: "DONE" },
      { id: "mid", meta: { name: "mid.png" }, state: "queued" },
      { id: "bad", meta: { name: "bad.png" }, state: "failed" },
      { id: "done", meta: { name: "dupe.png" }, state: "queued" },
      { id: "junk", meta: null, state: "queued" },
      { id: "noresult", meta: { name: "x.png" }, state: "done" },
    ],
    (meta) => !!meta && typeof meta.name === "string",
    (result) => typeof result === "string",
  );
  assert.deepEqual(manifest.map((m) => m.id), ["done", "mid", "bad"]);
  for (const item of manifest) {
    queue.add(item.id, item.meta, {
      ...(item.state === "done" ? { result: item.result } : {}),
      ...(item.state === "failed" ? { failed: true } : {}),
    });
  }
  await tick(); await tick();
  assert.deepEqual(runs, ["mid"], "done and failed files are not re-uploaded on restore");
  assert.deepEqual(queue.entries().map((e) => e.state), ["done", "done", "failed"]);
  // Adding the same id again cannot double-register.
  queue.add("mid", { name: "mid.png" });
  await tick();
  assert.deepEqual(runs, ["mid"]);
  assert.deepEqual(
    serializeUploads(queue.entries()).map((e) => `${e.id}:${e.state}`),
    ["done:done", "mid:done", "bad:failed"],
  );
});

test("downloads: bounded, shared, queued reads intercepted, connection closed once, resume kept", async () => {
  const started = [];
  const tasks = new Map();
  const queue = new ImageDownloadQueue({
    concurrency: 1,
    start: (key, resume) => {
      started.push({ key, resume });
      const gate = deferred();
      const task = {
        promise: gate.promise,
        gate,
        pauses: 0,
        cancels: 0,
        pause: async () => { task.pauses++; return `resume-${key}`; },
        cancel: () => { task.cancels++; },
      };
      tasks.set(key, task);
      return task;
    },
  });
  const first = queue.acquire("one");
  const shared = queue.acquire("one");
  const queued = queue.acquire("two");
  await tick();
  assert.deepEqual(started.map((s) => s.key), ["one"], "the bound holds and views share");

  queued.release();
  first.release();
  await tick();
  assert.deepEqual(started.map((s) => s.key), ["one"], "a queued read is intercepted before it is sent; the shared download continues");
  shared.release();
  await tick();
  assert.equal(tasks.get("one").pauses, 1, "the connection closes once, keeping resume state");
  assert.equal(tasks.get("one").cancels, 0);
  // A late reply after cancel is discarded, not cached.
  tasks.get("one").gate.resolve("late");
  await tick();
  const again = queue.acquire("one");
  await tick();
  assert.deepEqual(started[1], { key: "one", resume: "resume-one" }, "the next view resumes");
  tasks.get("one").gate.resolve("file-one");
  assert.equal(await again.promise, "file-one");
  again.release();
  const cached = queue.acquire("one");
  assert.equal(await cached.promise, "file-one");
  assert.equal(started.length, 2, "a completed download is served from the session cache");
  cached.release();
  queue.evict("one");
  const refetched = queue.acquire("one");
  await tick();
  assert.equal(started.length, 3, "eviction makes the next view fetch again");
  tasks.get("one").gate.resolve("file-one-2");
  assert.equal(await refetched.promise, "file-one-2");
  refetched.release();
});

test("downloads: releasing a queued resumed download keeps its resume state", async () => {
  const started = [];
  const tasks = new Map();
  const queue = new ImageDownloadQueue({
    concurrency: 1,
    start: (key, resume) => {
      started.push({ key, resume });
      const gate = deferred();
      const task = {
        promise: gate.promise,
        gate,
        pause: async () => `resume-${key}`,
        cancel: () => {},
      };
      tasks.set(key, task);
      return task;
    },
  });
  // Pause one download so its entry holds only resume state.
  queue.acquire("one").release();
  await tick();
  // Fill the one slot, queue the resumed download behind it, then leave
  // before it starts: the resume state must survive for the next view.
  const blocker = queue.acquire("blocker");
  queue.acquire("one").release();
  await tick();
  assert.deepEqual(started.map((s) => s.key), ["one", "blocker"]);
  tasks.get("blocker").gate.resolve("file-blocker");
  assert.equal(await blocker.promise, "file-blocker");
  blocker.release();
  const again = queue.acquire("one");
  await tick();
  assert.deepEqual(started[2], { key: "one", resume: "resume-one" }, "the next view still resumes");
  tasks.get("one").gate.resolve("file-one");
  assert.equal(await again.promise, "file-one");
  again.release();
});

test("downloads: a failing pause falls back to one cancel; failures are forgotten", async () => {
  let attempts = 0;
  const queue = new ImageDownloadQueue({
    concurrency: 2,
    start: () => {
      attempts++;
      const gate = deferred();
      const task = {
        promise: gate.promise,
        gate,
        cancels: 0,
        pause: async () => { throw new Error("no resume"); },
        cancel: () => { task.cancels++; },
      };
      queue.task = task;
      return task;
    },
  });
  const hold = queue.acquire("img");
  await tick();
  hold.release();
  hold.release();
  await tick();
  assert.equal(queue.task.cancels, 1, "exactly one fallback close across cancel paths");

  const retry = queue.acquire("img");
  await tick();
  assert.equal(attempts, 2);
  queue.task.gate.reject(new Error("offline"));
  await assert.rejects(retry.promise, /offline/);
  retry.release();
  const third = queue.acquire("img");
  await tick();
  assert.equal(attempts, 3, "a failed download is forgotten and fetched again");
  queue.task.gate.resolve("ok");
  assert.equal(await third.promise, "ok");
  third.release();
});

test("downloads: a view that returns while the last connection closes waits and resumes", async () => {
  const started = [];
  const gates = [];
  const pauseGate = deferred();
  const queue = new ImageDownloadQueue({
    concurrency: 1,
    start: (key, resume) => {
      started.push({ key, resume });
      const gate = deferred();
      gates.push(gate);
      return { promise: gate.promise, pause: () => pauseGate.promise, cancel: () => {} };
    },
  });
  queue.acquire("one").release();
  const again = queue.acquire("one");
  await tick();
  assert.equal(started.length, 1, "no second connection while the first is closing");
  pauseGate.resolve("resume-state");
  await tick();
  assert.deepEqual(started[1], { key: "one", resume: "resume-state" }, "the returning view resumes once the close lands");
  gates[1].resolve("file-one");
  assert.equal(await again.promise, "file-one");
  again.release();

  // Leaving again before the close lands keeps the resume state too.
  queue.acquire("two").release();
  queue.acquire("two").release();
  await tick();
  assert.equal(started.filter((s) => s.key === "two").length, 1, "the second view never started a download");
  const later = queue.acquire("two");
  await tick();
  assert.deepEqual(started.at(-1), { key: "two", resume: "resume-state" }, "the next view still resumes");
  gates.at(-1).resolve("file-two");
  assert.equal(await later.promise, "file-two");
  later.release();
});

test("the staged sweep deletes nothing when any manifest cannot be read, then resumes (#475)", () => {
  const staged = ["file:///staged/a", "file:///staged/b", "file:///staged/orphan"];
  const named = ["file:///staged/a", "file:///staged/b"];
  // One unreadable manifest may still name b: nothing is unreferenced yet.
  assert.deepEqual(
    planStagedSweep({ stagedUris: staged, namedUris: named, manifestFailures: 1 }),
    { deleteUris: [], skipped: true },
  );
  // The next fully successful read resumes normal cleanup of true orphans.
  assert.deepEqual(
    planStagedSweep({ stagedUris: staged, namedUris: named, manifestFailures: 0 }),
    { deleteUris: ["file:///staged/orphan"], skipped: false },
  );
});
