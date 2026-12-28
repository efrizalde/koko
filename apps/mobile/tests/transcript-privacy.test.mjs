import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { nativeModuleSource, seedSecure } from "./native-mocks.mjs";

const legacy = "koko-transcripts.db";
const encrypted = "koko-transcripts-v2.db";
const key = "koko.ink.transcript-cache-key";
const privacy = "koko.ink.transcript-cache-privacy";
const suffixes = ["", "-wal", "-shm", "-journal"];
const marker = "SYNTHETIC_TRANSCRIPT_DO_NOT_PERSIST_🚧";
const now = 2_000_000;
let caseId = 0;

const modules = {
  "expo-file-system": `
    import { existsSync, readFileSync, writeFileSync, readdirSync, unlinkSync } from "node:fs";
    import { join } from "node:path";
    const path = (root, name) => join(root.path ?? root, name ?? "");
    export const Paths = { get document() { return globalThis.fixture.root; } };
    export class Directory {
      constructor(root, name) { this.path = path(root, name); }
      list() { return readdirSync(this.path).map((name) => new File(this, name)); }
    }
    export class File {
      constructor(root, name) { this.name = name; this.path = path(root, name); }
      get exists() { return existsSync(this.path); }
      create() { writeFileSync(this.path, "", { flag: "wx" }); }
      write(text) { writeFileSync(this.path, text); }
      textSync() { return readFileSync(this.path, "utf8"); }
      delete() { unlinkSync(this.path); }
    }`,
  "expo-secure-store": `
    export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = "device-only";
    export async function getItemAsync(key) {
      const fixture = globalThis.fixture;
      fixture.calls.push(["read", key]);
      if (fixture.failRead === key) throw new Error("SecureStore unavailable");
      return globalThis.__secure.get(key) ?? null;
    }
    export async function setItemAsync(key, value) {
      const fixture = globalThis.fixture;
      if (fixture.failWrite === key) throw new Error("SecureStore unavailable");
      globalThis.__secure.set(key, value);
    }
    export async function deleteItemAsync(key) { globalThis.__secure.delete(key); }`,
  "expo-sqlite": `
    import { DatabaseSync } from "node:sqlite";
    import { join } from "node:path";
    export async function openDatabaseAsync(name) {
      const fixture = globalThis.fixture;
      fixture.calls.push(["open", name]);
      if (fixture.failOpen) throw new Error("SQLite unavailable");
      const db = new DatabaseSync(join(fixture.root, "SQLite", name));
      fixture.databases.push(db);
      db.exec("PRAGMA journal_mode=WAL");
      return {
        runAsync(sql, params) { return db.prepare(sql).run(...params); },
        getFirstAsync(sql, params) { return db.prepare(sql).get(...params) ?? null; },
        getAllAsync(sql, params) { return db.prepare(sql).all(...params); },
        closeAsync() { db.close(); },
      };
    }`,
  "expo-crypto": `
    import { createCipheriv, createDecipheriv } from "node:crypto";
    export { randomUUID } from "node:crypto";
    export function getRandomValues(bytes) { bytes.fill(7); return bytes; }
    export const AESKeySize = { AES256: 256 };
    export const AESEncryptionKey = {
      async generate() {
        const bytes = Buffer.alloc(32, ++globalThis.fixture.keys);
        return { bytes, encoded: async (encoding) => bytes.toString(encoding) };
      },
      async import(encoded, encoding) { return { bytes: Buffer.from(encoded, encoding) }; },
    };
    export const AESSealedData = { fromCombined: (data) => Buffer.from(data, "base64") };
    export async function aesEncryptAsync(input, key, { additionalData }) {
      const iv = Buffer.alloc(12);
      iv.writeUInt32BE(++globalThis.fixture.nonces);
      const cipher = createCipheriv("aes-256-gcm", key.bytes, iv);
      cipher.setAAD(additionalData);
      const combined = Buffer.concat([iv, cipher.update(input), cipher.final(), cipher.getAuthTag()]);
      return { combined: async (encoding) => combined.toString(encoding) };
    }
    export async function aesDecryptAsync(sealed, key, { additionalData }) {
      const cipher = createDecipheriv("aes-256-gcm", key.bytes, sealed.subarray(0, 12));
      cipher.setAAD(additionalData);
      cipher.setAuthTag(sealed.subarray(-16));
      return Buffer.concat([cipher.update(sealed.subarray(12, -16)), cipher.final()]);
    }`,
};

registerHooks({ resolve(specifier, context, next) {
  const source = modules[specifier] ?? nativeModuleSource(specifier);
  if (source) return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) {
    url.pathname += ".ts";
    return { shortCircuit: true, url: url.href };
  }
  return next(specifier, context);
} });

const disk = await import("../src/state/transcriptDisk.ts");
const { TranscriptCache } = await import("../../../packages/koko-client/src/transcriptCache.ts");
const savedMachines = Object.fromEntries(["remove", "keep"].map((id) => [`koko.ink.token.${id}`, "synthetic-token"]));
savedMachines["koko.ink.machines"] = JSON.stringify({ version: 1, records: ["remove", "keep"].map((id) => ({ machineId: id, name: id, member: false, routes: [{ kind: "direct_advertised", url: "http://localhost" }] })) });

function setup(t, items = {}) {
  const root = mkdtempSync(join(tmpdir(), "koko-transcript-test-"));
  mkdirSync(join(root, "SQLite"));
  seedSecure({ ...savedMachines, ...items });
  const fixture = globalThis.fixture = { root, calls: [], keys: 0, nonces: 0, databases: [] };
  t.after(() => {
    // A booted runtime keeps its SQLite handle open. Windows cannot remove its files until it closes.
    for (const db of fixture.databases) if (db.isOpen) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { fixture, file: (name) => join(root, "SQLite", name) };
}

function payload(message) {
  return { lastSeq: 5, data: { thread: {}, blocks: [{ text: message }], pendingApprovals: [], tasks: [], taskActivity: {}, lastSeq: 5 } };
}

function openCache(at = now) {
  const backend = disk.encryptedTranscriptStore();
  const { enabled, maxBytes, maxEntries, ttlMs } = disk.getTranscriptCachePrivacy();
  const cache = new TranscriptCache(backend.store, { enabled, schema: disk.TRANSCRIPT_SCHEMA, validate: disk.isCachedThread, limits: { maxBytes, maxEntries, ttlMs }, now: () => at });
  return { cache, close: backend.close };
}

async function startRuntime() {
  const runtime = await import(`../src/state/runtime.ts?restart=${++caseId}`);
  await runtime.boot();
  return runtime;
}

async function reloadPrivacy() {
  const restarted = await import(`../src/state/transcriptDisk.ts?restart=${++caseId}`);
  await restarted.loadTranscriptCachePrivacy();
  return restarted.getTranscriptCachePrivacy();
}

function cachedRows(file) {
  const db = new DatabaseSync(file(encrypted), { readOnly: true });
  try {
    return db.prepare("SELECT machine_id, thread_id FROM transcript_cache ORDER BY machine_id, thread_id").all().map((row) => [row.machine_id, row.thread_id]);
  } finally {
    db.close();
  }
}

test("encrypted snapshots survive restart, enforce TTL, and reject modified ciphertext and cursor", async (t) => {
  const { file, fixture } = setup(t, { [privacy]: JSON.stringify({ enabled: true, maxEntries: 4, maxBytes: 100_000, ttlMs: 100 }) });
  for (const suffix of suffixes) writeFileSync(file(legacy + suffix), marker);
  writeFileSync(file("koko-items.db"), "unrelated file");
  await disk.loadTranscriptCachePrivacy();
  assert.ok(suffixes.every((suffix) => !existsSync(file(legacy + suffix))));
  assert.equal(readFileSync(file("koko-items.db"), "utf8"), "unrelated file");
  const current = openCache();
  try {
    for (const thread of ["valid", "expired", "cursor", "tag"]) current.cache.schedule("keep", thread, () => payload(marker));
    await current.cache.flush();
    assert.ok(existsSync(file(encrypted + "-wal")), "exercise SQLite's WAL, not just the main file");
    for (const suffix of suffixes) {
      const path = file(encrypted + suffix);
      if (existsSync(path)) assert.equal(readFileSync(path).includes(Buffer.from(marker)), false);
    }
    assert.equal(fixture.keys, 1, "one device key, reused across opens");
  } finally { await current.close(); }
  const db = new DatabaseSync(file(encrypted));
  try {
    db.prepare("UPDATE transcript_cache SET used_at = ? WHERE thread_id = 'expired'").run(now - 101);
    db.exec("UPDATE transcript_cache SET last_seq = 6 WHERE thread_id = 'cursor'");
    const { body } = db.prepare("SELECT body FROM transcript_cache WHERE thread_id = 'tag'").get();
    const sealed = Buffer.from(body, "base64");
    sealed[sealed.length - 1] ^= 1;
    db.prepare("UPDATE transcript_cache SET body = ? WHERE thread_id = 'tag'").run(sealed.toString("base64"));
  } finally { db.close(); }
  assert.equal((await reloadPrivacy()).ttlMs, 100);
  const restarted = openCache(now + 5);
  try {
    assert.deepEqual(await restarted.cache.load("keep", "valid"), payload(marker));
    assert.equal(await restarted.cache.load("keep", "expired"), undefined);
    assert.equal(await restarted.cache.load("keep", "cursor"), undefined);
    assert.equal(await restarted.cache.load("keep", "tag"), undefined);
    assert.deepEqual(cachedRows(file), [["keep", "valid"]]);
  } finally { await restarted.close(); }
});

test("machine removal preserves other cached transcripts; disable clears files, key and sidecars before restart", async (t) => {
  const { file, fixture } = setup(t);
  await disk.loadTranscriptCachePrivacy();
  const original = openCache();
  try {
    original.cache.schedule("remove", "one", () => payload(marker));
    original.cache.schedule("keep", "one", () => payload("keep this"));
    await original.cache.flush();
  } finally { await original.close(); }
  for (const suffix of suffixes) writeFileSync(file(legacy + suffix), marker);
  const runtime = await startRuntime();
  await runtime.removeMachine("remove");
  assert.deepEqual(cachedRows(file), [["keep", "one"]]);
  assert.ok(suffixes.every((suffix) => !existsSync(file(legacy + suffix))));
  assert.equal(globalThis.__secure.has("koko.ink.token.keep"), true);
  writeFileSync(file("koko-list-cache.json"), "unrelated file");
  for (const suffix of suffixes.slice(1)) writeFileSync(file(encrypted + suffix), marker);
  await runtime.setMobileTranscriptCachePrivacy({ enabled: false, ttlMs: 42 });
  assert.ok(suffixes.every((suffix) => !existsSync(file(encrypted + suffix))));
  assert.equal(globalThis.__secure.has(key), false);
  assert.equal(readFileSync(file("koko-list-cache.json"), "utf8"), "unrelated file");

  // Simulate interruption after saving the off preference but before unlinking the cache.
  for (const suffix of suffixes) writeFileSync(file(encrypted + suffix), marker);
  fixture.calls.length = 0;
  assert.deepEqual(await reloadPrivacy(), { enabled: false, ttlMs: 42, maxEntries: 64, maxBytes: 64 * 1024 * 1024 });
  assert.deepEqual(fixture.calls, [["read", privacy]], "restart never opens SQLite with caching off");
  assert.ok(suffixes.every((suffix) => !existsSync(file(encrypted + suffix))));
});

test("archiving from the phone removes the saved copies, keyed by owning machine", async (t) => {
  const { file } = setup(t);
  await disk.loadTranscriptCachePrivacy();
  const original = openCache(Date.now());
  try {
    // A same id thread on another machine, and another thread, keep their copies.
    for (const [machine, thread] of [["remove", "shared"], ["remove", "child"], ["keep", "shared"], ["keep", "other"]])
      original.cache.schedule(machine, thread, () => payload(marker));
    await original.cache.flush();
  } finally { await original.close(); }
  const runtime = await startRuntime();
  // The archive receipt path threadActions calls: parent and children with it.
  await runtime.noteArchiveReceipt("shared", ["child"], "remove");
  assert.deepEqual(cachedRows(file), [["keep", "other"], ["keep", "shared"]]);
  // The archive event path, keyed by the machine that sent it.
  await runtime.noteArchiveEvent("keep", { kind: "thread_archived", thread_id: "shared" });
  assert.deepEqual(cachedRows(file), [["keep", "other"]]);
});

test("closed-client reconciliation removes archived copies and keeps same id copies elsewhere", async (t) => {
  const { file } = setup(t);
  await disk.loadTranscriptCachePrivacy();
  const original = openCache(Date.now());
  try {
    for (const [machine, thread] of [["remove", "shared"], ["remove", "child"], ["remove", "live"], ["remove", "deleted"], ["keep", "shared"], ["keep", "deleted"]])
      original.cache.schedule(machine, thread, () => payload(marker));
    await original.cache.flush();
  } finally { await original.close(); }
  const runtime = await startRuntime();
  const calls = [];
  const owner = {
    call: async (method, params) => {
      calls.push([method, params]);
      // Complete read: no row for "deleted" means it was deleted while closed.
      return { threads: [
        { id: "shared", status: "archived" },
        { id: "child", status: "archived" },
        { id: "live", status: "idle" },
      ], complete: true };
    },
  };
  assert.equal(await runtime.reconcileArchivedSavedTranscripts(owner, "remove"), true);
  assert.deepEqual(calls, [["threads.list", { include_archived: true, include_subagents: true, include_inbound: true }]]);
  assert.deepEqual(cachedRows(file), [["keep", "deleted"], ["keep", "shared"], ["remove", "live"]]);
  // A failed read forgets nothing and answers false for a later retry.
  const away = { call: async () => { throw new Error("away"); } };
  assert.equal(await runtime.reconcileArchivedSavedTranscripts(away, "keep"), false);
  assert.deepEqual(cachedRows(file), [["keep", "deleted"], ["keep", "shared"], ["remove", "live"]]);
});

test("unavailable preferences, keys, or SQLite never cause a plaintext fallback", async (t) => {
  const { fixture, file } = setup(t);
  writeFileSync(file(legacy + "-wal"), marker);
  fixture.failRead = privacy;
  assert.equal((await reloadPrivacy()).enabled, false);
  assert.deepEqual(fixture.calls, [["read", privacy]]);
  assert.equal(existsSync(file(legacy + "-wal")), false);
  fixture.failRead = key;
  await disk.loadTranscriptCachePrivacy();
  const blocked = openCache();
  try {
    blocked.cache.schedule("keep", "one", () => payload(marker));
    await blocked.cache.flush();
    assert.equal(await blocked.cache.load("keep", "one"), undefined);
    assert.ok(fixture.calls.every(([op]) => op !== "open"));
    fixture.failRead = undefined;
    fixture.failWrite = key;
    assert.equal(await blocked.cache.load("keep", "one"), undefined);
    assert.ok(fixture.calls.every(([op]) => op !== "open"));
    fixture.failWrite = undefined;
    fixture.failOpen = true;
    assert.equal(await blocked.cache.load("keep", "one"), undefined);
    assert.equal(existsSync(file(encrypted)), false);
  } finally { await blocked.close(); }

  fixture.failOpen = false;
  const recovered = openCache();
  try {
    recovered.cache.schedule("keep", "one", () => payload(marker));
    await recovered.cache.flush();
    assert.deepEqual(await recovered.cache.load("keep", "one"), payload(marker));
  } finally { await recovered.close(); }
  globalThis.__secure.delete(key);
  const keyLost = openCache();
  try {
    assert.equal(await keyLost.cache.load("keep", "one"), undefined);
    assert.deepEqual(cachedRows(file), [], "a missing key drops old ciphertext before creating a replacement");
  } finally { await keyLost.close(); }
});
