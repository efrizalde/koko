// #248 on the phone: the disk copy of opened transcripts (expo-sqlite adapter, versions, eviction, wipes),
// the cached copy shown at once and resumed from its cursor, the thread list by cursor, and bounded prefetch.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nativeModuleSource, seedSecure } from "./native-mocks.mjs";
import { PROTOCOL_VERSION } from "../../../packages/koko-client/src/types.ts";
seedSecure({
  "koko.ink.machines": JSON.stringify({ version: 1, records: [{ machineId: "host", name: "Mac", routes: [{ kind: "direct_advertised", url: "http://localhost" }], member: false }] }),
  "koko.ink.active": "host",
  "koko.ink.token.host": "fixture",
});
const unsubscribers = [];
globalThis.reconnectSubscribe = (subscribe, getSnapshot) => {
  unsubscribers.push(subscribe(() => {}));
  return getSnapshot();
};
// A small SQLite stand-in for expo-sqlite: enough of the SQL the transcript cache issues.
const tables = new Map();
const fakeSqlite = `
  const rows = globalThis.__sqliteRows ??= new Map();
  const key = (m, t) => m + "\\u0000" + t;
  export async function openDatabaseAsync() {
    return {
      async runAsync(sql, params) {
        (globalThis.__sql ??= []).push(sql);
        if (sql.startsWith("CREATE")) return {};
        if (sql.startsWith("PRAGMA")) return {};
        if (sql.startsWith("VACUUM")) return {};
        if (sql.startsWith("INSERT")) { const [m, t, schema, last_seq, bytes, used_at, body] = params; rows.set(key(m, t), { machine_id: m, thread_id: t, schema, last_seq, bytes, used_at, body }); return {}; }
        if (sql.startsWith("UPDATE")) { const row = rows.get(key(params[1], params[2])); if (row) row.used_at = params[0]; return {}; }
        if (sql.startsWith("DELETE FROM transcript_cache WHERE machine_id = ? AND")) { rows.delete(key(params[0], params[1])); return {}; }
        if (sql.startsWith("DELETE FROM transcript_cache WHERE machine_id = ?")) { for (const [k, r] of rows) if (r.machine_id === params[0]) rows.delete(k); return {}; }
        if (sql.startsWith("DELETE")) { rows.clear(); return {}; }
        throw new Error("unexpected " + sql);
      },
      async getFirstAsync(sql, params) { return rows.get(key(params[0], params[1])) ?? null; },
      async getAllAsync() { return [...rows.values()].map(({ body, last_seq, ...rest }) => rest); },
    };
  }`;
const fakeFs = `
  const files = globalThis.__files ??= new Map();
  export const Paths = { document: "/doc" };
  export class Directory {
    list() { return [...files.keys()].map((name) => new File(Paths.document, name)); }
  }
  export class File {
    constructor(_dir, name) { this.name = name; }
    get exists() { return files.has(this.name); }
    create() { if (!files.has(this.name)) files.set(this.name, ""); }
    writeSync(text) { files.set(this.name, text); }
    textSync() { return files.get(this.name) ?? ""; }
    delete() { files.delete(this.name); }
  }`;
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "expo-sqlite") return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(fakeSqlite)}` };
  if (specifier === "expo-file-system") return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(fakeFs)}` };
  const source = nativeModuleSource(specifier);
  if (source) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });
const disk = await import("../src/state/transcriptDisk.ts");
const { memoryTranscriptCacheStore } = await import("../../../packages/koko-client/src/transcriptCache.ts");
const runtime = await import("../src/state/runtime.ts");

const thread = (id, last_seq = 1, extra = {}) => ({ id, project_id: "project", last_seq, status: "idle", pinned: false, title: id, provider: { kind: "codex" }, created_at: "2026-10-01T00:00:00Z", updated_at: `2026-10-0${Math.min(9, last_seq)}T00:00:00Z`, ...extra });
const state = (id, lastSeq, text = "Hello") => ({
  thread: thread(id, lastSeq), blocks: [{ kind: "assistant", id: "m1", turnId: "turn", at: "2026-10-01T00:00:00Z", seq: lastSeq, text, complete: true }],
  pendingApprovals: [], checkpoints: [], lastSeq, loaded: true, nextBeforeSeq: null, tasks: [], taskActivity: {},
});
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };

// ---- the disk cache ----

test("the expo-sqlite store saves, loads, rejects another schema and wipes a machine or everything", async () => {
  globalThis.__sqliteRows?.clear();
  const store = disk.defaultTranscriptStore("test-transcripts.db");
  const timers = [];
  const { TranscriptCache } = await import("../../../packages/koko-client/src/transcriptCache.ts");
  const make = (schema) => new TranscriptCache(store, { schema, validate: disk.isCachedThread, timers: { setTimeout: (fn) => (timers.push(fn), timers.length), clearTimeout: () => {} } });
  const cache = make(disk.TRANSCRIPT_SCHEMA);
  cache.schedule("mac", "t1", () => ({ lastSeq: 7, data: disk.savedThread(state("t1", 7)) }));
  cache.schedule("vps", "t2", () => ({ lastSeq: 3, data: disk.savedThread(state("t2", 3)) }));
  timers.splice(0).forEach((fn) => fn());
  await cache.flush();
  assert.ok(globalThis.__sql[0].startsWith("CREATE TABLE IF NOT EXISTS transcript_cache"), "the table is made once before the first statement");
  assert.equal(globalThis.__sql[1], "PRAGMA secure_delete = ON");
  assert.equal(globalThis.__sql.filter((s) => s.startsWith("CREATE TABLE")).length, 1);
  const loaded = await cache.load("mac", "t1");
  assert.equal(loaded.lastSeq, 7);
  assert.equal(loaded.data.blocks[0].text, "Hello");
  assert.equal("loadingEarlier" in loaded.data, false);
  // A record of another schema is a miss and is deleted.
  assert.equal(await make(disk.TRANSCRIPT_SCHEMA + 1).load("mac", "t1"), undefined);
  assert.equal(await cache.load("mac", "t1"), undefined);
  // A damaged record (not a thread state) is a miss too.
  globalThis.__sqliteRows.set("vps\u0000bad", { machine_id: "vps", thread_id: "bad", schema: disk.TRANSCRIPT_SCHEMA, last_seq: 1, bytes: 2, used_at: 1, body: "{}" });
  assert.equal(await make(disk.TRANSCRIPT_SCHEMA).load("vps", "bad"), undefined);
  await cache.wipeMachine("vps");
  assert.equal(await cache.load("vps", "t2"), undefined);
  cache.schedule("mac", "t3", () => ({ lastSeq: 1, data: disk.savedThread(state("t3", 1)) }));
  timers.splice(0).forEach((fn) => fn());
  await cache.flush();
  await cache.clear();
  assert.equal(globalThis.__sqliteRows.size, 0);
  const vacuumAt = globalThis.__sql.indexOf("VACUUM");
  const checkpointAt = globalThis.__sql.indexOf("PRAGMA wal_checkpoint(TRUNCATE)");
  assert.ok(globalThis.__sql.includes("PRAGMA secure_delete = ON"), "PRAGMA secure_delete = ON is issued");
  assert.ok(vacuumAt > 0, "VACUUM reclaims freed SQLite pages on clear");
  assert.ok(checkpointAt > vacuumAt, "wal_checkpoint(TRUNCATE) runs after VACUUM");
});

test("mobile privacy controls wipe populated disk + list caches and block writes while disabled", async () => {
  globalThis.__sqliteRows?.clear();
  globalThis.__sql = [];
  await disk.loadTranscriptCachePrivacy();
  const store = disk.defaultTranscriptStore("test-transcripts.db");
  const { listCache } = await import("../src/state/listCache.ts");

  // Seed both an expired row (epoch 1) and a live non-expired row.
  globalThis.__sqliteRows.set("mac\u0000expired", {
    machine_id: "mac",
    thread_id: "expired",
    schema: disk.TRANSCRIPT_SCHEMA,
    last_seq: 1,
    bytes: 10,
    used_at: 1,
    body: JSON.stringify(disk.savedThread(state("expired", 1, "Stale"))),
  });
  globalThis.__sqliteRows.set("mac\u0000live", {
    machine_id: "mac",
    thread_id: "live",
    schema: disk.TRANSCRIPT_SCHEMA,
    last_seq: 4,
    bytes: 12,
    used_at: Date.now(),
    body: JSON.stringify(disk.savedThread(state("live", 4, "Live secret"))),
  });
  const ttlCache = disk.createTranscriptDisk(store);
  assert.equal(await ttlCache.load("mac", "expired"), undefined, "stale record older than mobile TTL is rejected");
  assert.equal(globalThis.__sqliteRows.has("mac\u0000expired"), false, "expired row is deleted on load");
  assert.equal((await ttlCache.load("mac", "live")).lastSeq, 4, "live record stays cached before privacy disable");

  runtime.setTranscriptStore(store);
  const activeDisk = disk.createTranscriptDisk(store);
  await runtime.setMobileTranscriptCachePrivacy({ enabled: false });
  assert.equal(runtime.getTranscriptCachePrivacy().enabled, false);
  assert.equal(globalThis.__sqliteRows.size, 0, "disabling privacy wipes populated live rows immediately");
  activeDisk.setEnabled(false);
  activeDisk.schedule("mac", "new1", () => ({ lastSeq: 1, data: disk.savedThread(state("new1", 1, "Blocked")) }));
  await activeDisk.flush();
  assert.equal(globalThis.__sqliteRows.size, 0, "disabled cache never writes new transcripts");

  // Tightening ttlMs / maxEntries while enabled awaits eviction before resolving.
  const now = Date.now();
  await runtime.setMobileTranscriptCachePrivacy({ enabled: true, maxEntries: 64, ttlMs: disk.MOBILE_TRANSCRIPT_CACHE_TTL_MS });
  runtime.setTranscriptStore(store);
  globalThis.__sqliteRows.set("mac\u0000stale", {
    machine_id: "mac",
    thread_id: "stale",
    schema: disk.TRANSCRIPT_SCHEMA,
    last_seq: 1,
    bytes: 10,
    used_at: 1,
    body: JSON.stringify(disk.savedThread(state("stale", 1, "Expired"))),
  });
  globalThis.__sqliteRows.set("mac\u0000older", {
    machine_id: "mac",
    thread_id: "older",
    schema: disk.TRANSCRIPT_SCHEMA,
    last_seq: 2,
    bytes: 10,
    used_at: now - 1_000,
    body: JSON.stringify(disk.savedThread(state("older", 2, "Older"))),
  });
  globalThis.__sqliteRows.set("mac\u0000newest", {
    machine_id: "mac",
    thread_id: "newest",
    schema: disk.TRANSCRIPT_SCHEMA,
    last_seq: 3,
    bytes: 10,
    used_at: now,
    body: JSON.stringify(disk.savedThread(state("newest", 3, "Newest"))),
  });
  await runtime.setMobileTranscriptCachePrivacy({ enabled: true, maxEntries: 1, ttlMs: 5_000 });
  assert.equal(globalThis.__sqliteRows.size, 1, "tightening setMobileTranscriptCachePrivacy evicts expired and excess rows before resolving");
  assert.equal(globalThis.__sqliteRows.has("mac\u0000newest"), true);

  // Populate SQLite transcripts, pre-boot listCache file, persisted MachineCache JSON (without calling set.load()), and list prefs; wipeAllLocalCaches clears all of them before boot().
  globalThis.__files ??= new Map();
  globalThis.__files.set(
    "koko-list-cache.json",
    JSON.stringify({ v: 1, machines: { host: { notes: { savedAt: now, data: [{ id: "n1" }] } } } }),
  );
  globalThis.__files.set(
    "koko-machine-cache.json",
    JSON.stringify({ v: 1, machines: [{ machineId: "host", savedAt: now, projects: [{ id: "p1", name: "Proj" }], threads: [thread("t2", 2)] }] }),
  );
  globalThis.__files.set("koko-list-host.json", JSON.stringify({ unread: { t2: true }, attentionDismissals: {}, projectOrder: [], olderOpen: {} }));
  await runtime.wipeAllLocalCaches();
  assert.equal(globalThis.__sqliteRows.size, 0, "wipeAllLocalCaches wipes populated SQLite rows");
  assert.equal(listCache().get("host", "notes"), undefined, "wipeAllLocalCaches clears listCache");
  assert.deepEqual(
    JSON.parse(globalThis.__files.get("koko-list-cache.json")),
    { v: 1, machines: {} },
    "wipeAllLocalCaches overwrites pre-boot koko-list-cache.json on disk before boot()",
  );
  assert.deepEqual(
    JSON.parse(globalThis.__files.get("koko-machine-cache.json")),
    { v: 1, machines: [] },
    "wipeAllLocalCaches overwrites persisted MachineCache on disk even before machineHub().set.load()",
  );
  assert.equal(globalThis.__files.has("koko-list-host.json"), false, "wipeAllLocalCaches deletes saved machine list prefs");
  await runtime.setMobileTranscriptCachePrivacy({ enabled: true, maxEntries: 64, maxBytes: 64 * 1024 * 1024, ttlMs: disk.MOBILE_TRANSCRIPT_CACHE_TTL_MS });
});

test("the least recently used transcripts go first past the entry and byte bounds", async () => {
  const { TranscriptCache } = await import("../../../packages/koko-client/src/transcriptCache.ts");
  const store = memoryTranscriptCacheStore();
  let now = 0;
  const timers = [];
  const cache = new TranscriptCache(store, { schema: 1, validate: disk.isCachedThread, limits: { maxEntries: 2 }, now: () => ++now, timers: { setTimeout: (fn) => (timers.push(fn), 1), clearTimeout: () => {} } });
  for (const id of ["a", "b"]) cache.schedule("mac", id, () => ({ lastSeq: 1, data: disk.savedThread(state(id, 1)) }));
  timers.splice(0).forEach((fn) => fn());
  await cache.flush();
  await cache.load("mac", "a"); // "a" is now the most recently used
  cache.schedule("mac", "c", () => ({ lastSeq: 1, data: disk.savedThread(state("c", 1)) }));
  timers.splice(0).forEach((fn) => fn());
  await cache.flush();
  assert.deepEqual([...store.rows.values()].map((row) => row.threadId).sort(), ["a", "c"]);
});

test("a long thread saves its newest turns from a turn's start, and loads older ones from there", () => {
  const blocks = [];
  for (let i = 0; i < 500; i++) blocks.push({ kind: "assistant", id: `m${i}`, turnId: `turn${Math.floor(i / 7)}`, at: "", seq: i + 1, text: "x", complete: true });
  const saved = disk.savedThread({ ...state("t", 500), blocks, loadingEarlier: true });
  assert.ok(saved.blocks.length <= disk.SAVED_BLOCKS);
  assert.notEqual(saved.blocks[0].turnId, blocks[blocks.length - disk.SAVED_BLOCKS - 1].turnId === saved.blocks[0].turnId ? "" : "x");
  const first = saved.blocks[0];
  assert.equal(blocks[blocks.indexOf(blocks.find((b) => b.id === first.id)) - 1].turnId !== first.turnId, true, "starts at a turn boundary");
  assert.equal(saved.nextBeforeSeq, first.seq);
  assert.equal("loadingEarlier" in saved, false);
});

// ---- the runtime: cached copy, cursor resume, list cursor, prefetch ----

const sockets = [];
let listHead = 40;
let changed = [];
const gets = [];
const subscribes = [];
class Socket {
  readyState = 0; sent = [];
  constructor() { sockets.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  close() { this.readyState = 3; }
  frame(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
  reply(request, result) { this.frame({ jsonrpc: "2.0", id: request.id, result }); }
  send(text) {
    const request = JSON.parse(text); this.sent.push(request);
    let result;
    switch (request.method) {
      case "daemon.info": result = { protocol_version: PROTOCOL_VERSION, environment_id: "host", machine_id: "host", features: [] }; break;
      case "events.subscribe": subscribes.push(request); return;
      case "providers.list": return;
      case "threads.list":
        result = request.params.since_seq !== undefined
          ? { threads: changed, head_seq: listHead, activity: [] }
          : { threads: [thread("a", 3), thread("b", 9), thread("c", 2), ...Array.from({ length: 8 }, (_, i) => thread(`p${i}`, 1))], head_seq: listHead, omitted: [{ project_id: "project", count: 30 }], activity: [] };
        break;
      case "projects.list": result = { projects: [{ id: "project", name: "project", path: "/p", is_git: true, brief_in_all_threads: false, created_at: "", updated_at: "" }] }; break;
      case "threads.get":
        gets.push(request);
        return;
      case "approvals.list": result = { approvals: [] }; break;
      case "queue.list": result = { messages: [] }; break;
      case "settings.get": result = { default_provider: "codex", providers: {} }; break;
      default: result = {};
    }
    queueMicrotask(() => this.reply(request, result));
  }
}
const page = (id, seq, text = "Fresh") => ({ thread: thread(id, seq), transcript: [{ role: "assistant", id: "m1", turn_id: "turn", seq, text, complete: true }], pending_approvals: [], as_of_seq: 50 });

test("a cached thread shows at once, resumes from its cursor with a gap snapshot, and lists come by cursor", async (t) => {
  const previousSocket = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  const store = memoryTranscriptCacheStore();
  // "p7" was opened in an earlier session, at seq 5.
  store.rows.set("host\u0000p7", { machineId: "host", threadId: "p7", schema: disk.TRANSCRIPT_SCHEMA, lastSeq: 5, bytes: 10, usedAt: Date.now(), body: JSON.stringify(disk.savedThread(state("p7", 5, "Cached answer"))) });
  runtime.setTranscriptStore(store);
  t.after(() => { unsubscribers.forEach((fn) => fn()); runtime.connect(null); runtime.resetMachineHub(); globalThis.WebSocket = previousSocket; });
  await runtime.boot();
  const host = sockets[0];
  host.open(); await settle();
  host.reply(subscribes.shift(), { subscription_id: "all", head_seq: 40, replay_ready: true }); await settle();
  host.frame({ jsonrpc: "2.0", method: "events.ready", params: { subscription_id: "all", head_seq: 40 } }); await settle();

  // The first list is bounded per project and remembers what it left out.
  const firstList = host.sent.find((r) => r.method === "threads.list");
  assert.equal(firstList.params.settled_limit, 25);
  assert.equal(firstList.params.since_seq, undefined);
  assert.equal(runtime.omittedThreads("project"), 30);
  const before = runtime.getState().threads;

  // Warming after the launch: p7's saved copy (the most recently used, and
  // already past its listed seq) is in memory ahead of a tap, with no fetch.
  assert.equal(runtime.isThreadCached("p7"), true, "the likely thread's saved copy is warm");
  assert.equal(host.sent.some((r) => r.method === "threads.get" && r.params.thread_id === "p7"), false);

  // Prefetch: the top six rows at most, two at a time.
  runtime.prefetchThreads(before);
  await settle();
  assert.equal(gets.length, 2, "two first pages in flight");
  assert.ok(gets.every((g) => g.params.page_budget?.turns === 10 && g.params.transcript_limit === 60), "first pages by budget, with the old daemons' limit");
  assert.ok(gets.every((g) => g.params.include_tool_output === false), "first pages leave tool outputs out, so hydration cannot blow the byte budget");
  for (let round = 0; round < 6 && gets.length; round++) {
    for (const request of gets.splice(0)) host.reply(request, page(request.params.thread_id, 3));
    await settle();
  }
  const fetched = host.sent.filter((r) => r.method === "threads.get").map((r) => r.params.thread_id);
  assert.equal(fetched.length, 6, "bounded to the top six rows");
  assert.equal(fetched.includes("p7"), false);
  assert.ok(runtime.isThreadCached(fetched[0]));

  // A finger lands on a row past the top six: exactly that thread starts
  // loading at once, before any press ends or screen mounts.
  runtime.warmPressedThread("p3");
  await settle();
  const pressed = host.sent.filter((r) => r.method === "threads.get").map((r) => r.params.thread_id);
  assert.deepEqual(pressed.slice(fetched.length), ["p3"]);
  for (const request of gets.splice(0)) host.reply(request, page(request.params.thread_id, 3));
  await settle();

  // Opening the cached thread: its copy is there before the machine answers, with no first-page read.
  runtime.useThread("p7");
  await settle();
  const shown = runtime.useThread("p7");
  assert.equal(shown.loaded, true);
  assert.equal(shown.blocks[0].text, "Cached answer");
  const getsBefore = host.sent.filter((r) => r.method === "threads.get").length;
  const opening = runtime.ensureThread("p7");
  await settle();
  const resume = subscribes.shift();
  assert.equal(resume.params.thread_id, "p7");
  assert.equal(resume.params.after_seq, 5, "resumes from the cached cursor");
  assert.equal(resume.params.gap_snapshot.page_budget.turns, 10, "a big gap comes back as a first page");
  assert.equal(resume.params.gap_snapshot.include_tool_output, false, "a gap snapshot leaves tool outputs out too");
  // A live event of the main stream arrives meanwhile: it waits for the catch-up.
  host.frame({ jsonrpc: "2.0", method: "event", params: { subscription_id: "all", event: { thread_id: "p7", turn_id: "turn", at: "", seq: 52, kind: "assistant_text_delta", message_id: "m2", origin: { kind: "root" }, delta: "Live" } } });
  await settle();
  host.reply(resume, { subscription_id: "one", head_seq: 50, replay_ready: true, snapshot: page("p7", 50, "Gap snapshot") });
  await settle();
  host.frame({ jsonrpc: "2.0", method: "events.ready", params: { subscription_id: "one", head_seq: 50 } });
  await opening;
  await new Promise((resolve) => setTimeout(resolve, 40));
  const caught = runtime.useThread("p7");
  assert.equal(caught.lastSeq, 52, "the event received during the catch-up was replayed after it");
  assert.equal(caught.blocks[0].text, "Gap snapshot");
  assert.equal(host.sent.filter((r) => r.method === "threads.get").length, getsBefore, "no threads.get for a resumed thread");
  assert.ok(host.sent.some((r) => r.method === "events.unsubscribe" && r.params.subscription_id === "one"), "the catch-up subscription closes");

  // Activity: only rows changed since the cursor come back, and unchanged rows keep their objects.
  changed = [thread("a", 4, { status: "running" })];
  listHead = 60;
  host.frame({ jsonrpc: "2.0", method: "event", params: { subscription_id: "all", event: { thread_id: "a", turn_id: "t", at: "", seq: 61, kind: "approval_resolved", approval_id: "x", decision: "allow_once" } } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await settle();
  const cursorRead = host.sent.filter((r) => r.method === "threads.list").at(-1);
  assert.equal(cursorRead.params.since_seq, 40);
  const after = runtime.getState().threads;
  assert.equal(after.find((x) => x.id === "a").status, "running");
  assert.equal(after.find((x) => x.id === "c"), before.find((x) => x.id === "c"), "an unchanged row is the same object");

  // "Show more" pages older settled threads of a project in.
  await Promise.race([runtime.loadMoreThreads("project"), settle()]);
  const more = host.sent.filter((r) => r.method === "threads.list").at(-1);
  assert.equal(more.params.project_id, "project");
  assert.equal(typeof more.params.settled_offset, "number");

  store.rows.set("other\u0000keep", { machineId: "other", threadId: "keep", schema: disk.TRANSCRIPT_SCHEMA, lastSeq: 1, bytes: 10, usedAt: Date.now(), body: JSON.stringify(state("keep", 1)) });
  host.onclose({ code: 4401 });
  await settle();
  assert.equal(runtime.useThread("p7").loaded, false, "revocation evicts the open transcript");
  assert.ok([...store.rows.values()].every((row) => row.machineId !== "host"), "revocation removes this machine's disk records");
  assert.equal(store.rows.has("other\u0000keep"), true, "revocation leaves other machines alone");
});

test("a daemon without list cursors gets the whole list every time", async () => {
  const { applyThreadList, refreshParams } = await import("../../../packages/koko-client/src/threadListCursor.ts");
  const first = applyThreadList(undefined, refreshParams(undefined), { threads: [thread("a")] });
  assert.equal(first.headSeq, undefined);
  assert.equal(refreshParams(first, { include_archived: true }).since_seq, undefined);
});
