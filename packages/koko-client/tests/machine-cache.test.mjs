import test from "node:test";
import assert from "node:assert/strict";
import { MachineCache } from "../src/machineCache.ts";
import { memoryCacheStorage } from "./machine-fakes.mjs";

const thread = (n, extra = {}) => ({
  id: `t${n}`,
  project_id: "p",
  title: `Thread ${n}`,
  updated_at: new Date(Date.UTC(2026, 9, 1, 0, 0, n)).toISOString(),
  ...extra,
});
const project = (n) => ({ id: `p${n}`, name: `Project ${n}` });

test("a machine keeps its newest 300 threads and nothing else", () => {
  const cache = new MachineCache();
  const threads = Array.from({ length: 450 }, (_, n) => thread(n));
  const snapshot = cache.put("mac", { projects: [project(1)], threads }, 1000);
  assert.equal(snapshot.threads.length, 300);
  assert.equal(snapshot.threads[0].id, "t449");
  assert.equal(snapshot.threads.at(-1).id, "t150");
  assert.equal(snapshot.savedAt, 1000);
});

test("projects, machines and bytes are bounded", () => {
  const cache = new MachineCache(undefined, { projectsPerMachine: 5, machines: 3, bytesPerMachine: 2000 });
  cache.put("a", { projects: Array.from({ length: 9 }, (_, n) => project(n)), threads: [] }, 1);
  assert.equal(cache.get("a").projects.length, 5);
  cache.put("b", { projects: [], threads: [] }, 2);
  cache.put("c", { projects: [], threads: [] }, 3);
  cache.put("d", { projects: [], threads: [] }, 4);
  assert.deepEqual(cache.machineIds().sort(), ["b", "c", "d"]);
  const fat = Array.from({ length: 100 }, (_, n) => thread(n, { title: "x".repeat(200) }));
  const snapshot = cache.put("fat", { projects: [], threads: fat }, 5);
  assert.ok(JSON.stringify({ projects: snapshot.projects, threads: snapshot.threads }).length <= 2000);
  assert.ok(snapshot.threads.length > 0);
  assert.equal(snapshot.threads[0].id, "t99", "the newest survive");
});

test("a fresh read replaces the machine's entry whole", () => {
  const cache = new MachineCache();
  cache.put("mac", { projects: [project(1), project(2)], threads: [thread(1), thread(2)] }, 1);
  const next = cache.put("mac", { projects: [project(3)], threads: [thread(3)] }, 2);
  assert.deepEqual(next.projects.map((p) => p.id), ["p3"]);
  assert.deepEqual(cache.get("mac").threads.map((t) => t.id), ["t3"]);
  assert.equal(cache.get("mac").savedAt, 2);
});

test("the cache survives a restart through the storage it was given", async () => {
  const storage = memoryCacheStorage();
  const first = new MachineCache(storage);
  first.put("mac", { projects: [project(1)], threads: [thread(1)] }, 42);
  first.put("pc", { projects: [], threads: [thread(2)] }, 43);
  await first.flush();
  assert.equal(storage.writes, 1, "puts in a row write once");
  const second = new MachineCache(storage);
  await second.load();
  assert.deepEqual(second.get("mac").threads.map((t) => t.id), ["t1"]);
  assert.equal(second.get("mac").savedAt, 42);
  assert.deepEqual(second.machineIds().sort(), ["mac", "pc"]);
  second.delete("pc");
  await second.flush();
  const third = new MachineCache(storage);
  await third.load();
  assert.deepEqual(third.machineIds(), ["mac"]);
});

test("a damaged, foreign or oversized file is ignored or trimmed, never thrown", async () => {
  for (const text of ["", "not json", "[]", JSON.stringify({ v: 99, machines: [] }), JSON.stringify({ v: 1, machines: "x" })]) {
    const cache = new MachineCache(memoryCacheStorage(text));
    await cache.load();
    assert.deepEqual(cache.machineIds(), []);
  }
  const big = {
    v: 1,
    machines: [
      { machineId: "mac", savedAt: 1, projects: [{ id: "p" }, 7, null], threads: Array.from({ length: 500 }, (_, n) => thread(n)) },
      { machineId: 5, savedAt: 1 },
    ],
  };
  const cache = new MachineCache(memoryCacheStorage(JSON.stringify(big)));
  await cache.load();
  assert.deepEqual(cache.machineIds(), ["mac"]);
  assert.equal(cache.get("mac").threads.length, 300);
  assert.equal(cache.get("mac").projects.length, 1);
  const failing = new MachineCache({ read: () => { throw new Error("disk"); }, write: () => {} });
  await failing.load();
  assert.deepEqual(failing.machineIds(), []);
});

test("a failing write never breaks the app", async () => {
  const cache = new MachineCache({ read: () => null, write: () => { throw new Error("full"); } });
  cache.put("mac", { projects: [], threads: [] }, 1);
  await cache.flush();
  assert.ok(cache.get("mac"));
});

test("clear overwrites populated storage even before load and supersedes an in-flight load", async () => {
  const storage = memoryCacheStorage();
  const initial = new MachineCache(storage);
  initial.put("mac", { projects: [project(1)], threads: [thread(1)] }, 10);
  await initial.flush();

  // Cold-start instance that has never called load(): clear() must still overwrite storage.
  const cold = new MachineCache(storage);
  cold.clear();
  await cold.flush();
  const afterClear = new MachineCache(storage);
  await afterClear.load();
  assert.deepEqual(afterClear.machineIds(), []);

  // An in-flight async load() must not repopulate entries if clear() ran while read() was pending.
  const seed = new MachineCache(storage);
  seed.put("mac", { projects: [project(2)], threads: [thread(2)] }, 20);
  await seed.flush();
  let releaseRead;
  const delayedStorage = {
    read: () => new Promise((resolve) => { releaseRead = () => resolve(storage.read()); }),
    write: (text) => storage.write(text),
  };
  const racing = new MachineCache(delayedStorage);
  const loadPromise = racing.load();
  racing.clear();
  await racing.flush();
  releaseRead();
  await loadPromise;
  assert.deepEqual(racing.machineIds(), []);
  const reloaded = new MachineCache(storage);
  await reloaded.load();
  assert.deepEqual(reloaded.machineIds(), []);
});

test("a failed saved-file read never overwrites other machines and recovers on retry (#475)", async () => {
  const saved = JSON.stringify({
    v: 1,
    machines: [
      { machineId: "mac", savedAt: 10, projects: [project(1)], threads: [thread(1)] },
      { machineId: "pc", savedAt: 11, projects: [project(2)], threads: [thread(2)] },
    ],
  });
  let text = saved;
  let failRead = true;
  let writes = 0;
  const storage = {
    read: () => { if (failRead) throw new Error("storage hiccup"); return text; },
    write: (next) => { writes++; text = next; },
  };
  const cache = new MachineCache(storage);
  await cache.load();
  assert.deepEqual(cache.machineIds(), []);
  assert.equal(cache.health().blocked, true);

  // A fresh put stays in memory; the saved file is not overwritten blind.
  cache.put("mac", { projects: [project(9)], threads: [thread(9)] }, 20);
  await cache.flush();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(writes, 0, "no persist while the saved file cannot be read");
  assert.equal(text, saved, "saved lists of every machine survive the hiccup");
  assert.equal(cache.health().failures >= 2, true);

  // Recovery merges: the fresh mac wins, pc is recovered, then it persists.
  failRead = false;
  await cache.load();
  await cache.flush();
  assert.deepEqual(cache.machineIds().sort(), ["mac", "pc"]);
  assert.deepEqual(cache.get("mac").threads.map((t) => t.id), ["t9"]);
  assert.deepEqual(cache.get("pc").threads.map((t) => t.id), ["t2"]);
  assert.equal(cache.health().blocked, false);
  const reloaded = new MachineCache(storage);
  await reloaded.load();
  assert.deepEqual(reloaded.machineIds().sort(), ["mac", "pc"]);

  // Unreadable contents block the same way; clear() is the manual reset.
  text = "not json";
  const damaged = new MachineCache(storage);
  await damaged.load();
  damaged.put("mac", { projects: [], threads: [] }, 30);
  await damaged.flush();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(text, "not json", "unreadable file is not overwritten");
  await damaged.load();
  assert.equal(damaged.health().persistent, true, "repeated failure is diagnosable, not a silent skip");
  damaged.clear();
  await damaged.flush();
  assert.deepEqual(JSON.parse(text), { v: 1, machines: [] });
  assert.equal(damaged.health().blocked, false);
});

test("a confirmed archive leaves the cached entry and flushes storage at once (#909)", async () => {
  let text;
  let flushes = 0;
  const storage = {
    read: () => text,
    write: (t) => { text = t; },
    flush: () => { flushes++; },
  };
  const cache = new MachineCache(storage);
  cache.put("mac", { projects: [project(1)], threads: [thread(1), thread(2)] }, 10);
  await cache.flush();
  assert.equal(cache.removeThread("mac", "t1", 11), true);
  await cache.flush();
  assert.deepEqual(cache.get("mac").threads.map((t) => t.id), ["t2"]);
  assert.ok(!text.includes('"t1"'), "the saved file no longer holds the archived thread");
  assert.ok(flushes >= 2, "the write is pushed through storage's quiet-moment delay");
  assert.equal(cache.removeThread("mac", "t1", 12), false, "a repeat changes nothing");
  assert.equal(cache.removeThread("nobody", "t2", 12), false, "no entry is invented");

  // Restore is the mirror: back in the entry and the file, unless a newer row stands.
  assert.equal(cache.upsertThread("mac", thread(1, { status: "idle", last_seq: 9 }), 13), true);
  await cache.flush();
  assert.deepEqual(cache.get("mac").threads.map((t) => t.id).sort(), ["t1", "t2"]);
  assert.ok(text.includes('"t1"'));
  assert.equal(cache.upsertThread("mac", thread(1, { status: "idle", last_seq: 3, title: "stale" }), 14), false);
  assert.notEqual(cache.get("mac").threads.find((t) => t.id === "t1").title, "stale");
  assert.equal(cache.upsertThread("nobody", thread(9), 14), false, "no partial entry is invented");
});
