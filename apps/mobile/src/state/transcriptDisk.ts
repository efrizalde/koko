// Transcript snapshots are stored as authenticated ciphertext. An unavailable key costs only the cache.
import { Platform } from "react-native";
import { Directory, File, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import type * as Crypto from "expo-crypto";
import type * as SQLite from "expo-sqlite";
import {
  sqliteTranscriptCacheStore,
  TranscriptCache,
  type SqlDatabase,
  type TranscriptCacheStore,
  type TranscriptCacheRow,
} from "../../../../packages/koko-client/src/transcriptCache";
import type { ThreadState } from "./transcript";

/** Bump whenever `CachedThread` (the saved `ThreadState`) changes shape. */
export const TRANSCRIPT_SCHEMA = 1;
const LEGACY_DATABASE = "koko-transcripts.db";
const DATABASE = "koko-transcripts-v2.db";
const KEY = "koko.ink.transcript-cache-key";
const PRIVACY = "koko.ink.transcript-cache-privacy";
const deviceOnly = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
/** Default retention window for mobile cached transcripts (7 days). */
export const MOBILE_TRANSCRIPT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface TranscriptCachePrivacy {
  enabled: boolean;
  maxEntries: number;
  maxBytes: number;
  ttlMs?: number;
}

const defaults: TranscriptCachePrivacy = {
  enabled: true,
  maxEntries: 64,
  maxBytes: 64 * 1024 * 1024,
  ttlMs: MOBILE_TRANSCRIPT_CACHE_TTL_MS,
};
let privacyConfig: TranscriptCachePrivacy = { ...defaults, enabled: false };

export async function loadTranscriptCachePrivacy(): Promise<void> {
  if (Platform.OS === "web") return;
  try {
    deleteDatabaseFiles(LEGACY_DATABASE);
    const raw = await SecureStore.getItemAsync(PRIVACY, deviceOnly);
    const saved = raw === null ? defaults : parsePrivacy(raw);
    if (!saved.enabled) await purgeTranscriptFiles();
    privacyConfig = saved;
  } catch {
    privacyConfig = { ...defaults, enabled: false };
  }
}

function parsePrivacy(raw: string): TranscriptCachePrivacy {
  const { enabled, maxEntries, maxBytes, ttlMs } = JSON.parse(raw);
  if (typeof enabled !== "boolean" || !Number.isSafeInteger(maxEntries) || maxEntries < 1 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
      (ttlMs !== null && (!Number.isSafeInteger(ttlMs) || ttlMs < 0))) {
    throw new Error("Invalid transcript cache preferences");
  }
  return { enabled, maxEntries, maxBytes, ttlMs: ttlMs ?? undefined };
}

export async function persistTranscriptCachePrivacy(privacy: TranscriptCachePrivacy): Promise<void> {
  const raw = JSON.stringify({ ...privacy, ttlMs: privacy.ttlMs ?? null });
  parsePrivacy(raw);
  if (Platform.OS !== "web") await SecureStore.setItemAsync(PRIVACY, raw, deviceOnly);
}

function databaseFile(name: string) {
  return new File(new Directory(Paths.document, "SQLite"), name);
}

function deleteDatabaseFiles(...names: string[]) {
  const errors: unknown[] = [];
  for (const name of names) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      try {
        const file = databaseFile(name + suffix);
        if (file.exists) file.delete();
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (errors.length) throw new AggregateError(errors, "Could not remove transcript cache files");
}

export async function purgeTranscriptFiles(): Promise<void> {
  if (Platform.OS === "web") return;
  try {
    deleteDatabaseFiles(LEGACY_DATABASE, DATABASE);
  } finally {
    await SecureStore.deleteItemAsync(KEY, deviceOnly);
  }
}

export function getTranscriptCachePrivacy(): TranscriptCachePrivacy {
  return { ...privacyConfig };
}

export function setTranscriptCachePrivacy(patch: Partial<TranscriptCachePrivacy>): TranscriptCachePrivacy {
  privacyConfig = { ...privacyConfig, ...patch };
  return getTranscriptCachePrivacy();
}

/** What is saved of a thread: its state without the transient paging flag. */
export type CachedThread = Omit<ThreadState, "loadingEarlier">;

export function isCachedThread(data: unknown): data is CachedThread {
  const value = data as Partial<CachedThread> | null;
  return (
    !!value &&
    typeof value === "object" &&
    Array.isArray(value.blocks) &&
    Array.isArray(value.pendingApprovals) &&
    Array.isArray(value.tasks) &&
    typeof value.taskActivity === "object" &&
    typeof value.lastSeq === "number" &&
    !!value.thread &&
    typeof value.thread === "object"
  );
}

/** The `SqlDatabase` surface over expo-sqlite, opened on first use. */
export function expoSqlDatabase(name: string): SqlDatabase & { close(): Promise<void> } {
  let opened: Promise<SQLite.SQLiteDatabase> | undefined;
  // Loaded on first use: a build without the native module only loses the cache, it never fails to start.
  const db = () =>
    (opened ??= import("expo-sqlite").then((sqlite) => sqlite.openDatabaseAsync(name)).catch((error) => {
      opened = undefined;
      throw error;
    }));
  return {
    async close() {
      if (!opened) return;
      const connection = await opened;
      await connection.closeAsync();
      opened = undefined;
    },
    run: async (sql, params) => (await db()).runAsync(sql, params as SQLite.SQLiteBindParams),
    get: async <R,>(sql: string, params: readonly (string | number)[]) =>
      (await db()).getFirstAsync<R>(sql, params as SQLite.SQLiteBindParams),
    all: async <R,>(sql: string, params: readonly (string | number)[]) =>
      (await db()).getAllAsync<R>(sql, params as SQLite.SQLiteBindParams),
  };
}

/** A store whose table is created once before the first operation. */
function ensured(store: TranscriptCacheStore & { ensure(): unknown }): TranscriptCacheStore {
  let ready: Promise<unknown> | undefined;
  const ensure = () => (ready ??= Promise.resolve(store.ensure()).catch((error) => {
    ready = undefined;
    throw error;
  }));
  return {
    read: async (machineId, threadId) => (await ensure(), store.read(machineId, threadId)),
    write: async (row) => {
      await ensure();
      await store.write(row);
    },
    touch: async (machineId, threadId, usedAt) => {
      await ensure();
      await store.touch(machineId, threadId, usedAt);
    },
    remove: async (machineId, threadId) => {
      await ensure();
      await store.remove(machineId, threadId);
    },
    removeMachine: async (machineId) => {
      await ensure();
      await store.removeMachine(machineId);
    },
    clear: async () => {
      await ensure();
      await store.clear();
    },
    index: async () => (await ensure(), store.index()),
  };
}

export function defaultTranscriptStore(name: string): TranscriptCacheStore | undefined {
  if (Platform.OS === "web") return undefined;
  return ensured(sqliteTranscriptCacheStore(expoSqlDatabase(name)));
}

function associatedData(row: TranscriptCacheRow, encoder: TextEncoder) {
  return encoder.encode(JSON.stringify([row.machineId, row.threadId, row.schema, row.lastSeq]));
}

export interface EncryptedTranscriptStore {
  store: TranscriptCacheStore;
  close(): Promise<void>;
}

export function encryptedTranscriptStore(): EncryptedTranscriptStore {
  const db = expoSqlDatabase(DATABASE);
  const raw = sqliteTranscriptCacheStore(db);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let aes: typeof Crypto;
  let key: Crypto.AESEncryptionKey;
  const store = ensured({
    ...raw,
    async ensure() {
      aes = await import("expo-crypto");
      const saved = await SecureStore.getItemAsync(KEY, deviceOnly);
      if (saved === null) {
        deleteDatabaseFiles(DATABASE);
        key = await aes.AESEncryptionKey.generate(aes.AESKeySize.AES256);
        await SecureStore.setItemAsync(KEY, await key.encoded("base64"), deviceOnly);
      } else {
        key = await aes.AESEncryptionKey.import(saved, "base64");
      }
      await raw.ensure();
    },
    async read(machineId, threadId) {
      const row = await raw.read(machineId, threadId);
      if (!row) return;
      try {
        const opened = await aes.aesDecryptAsync(aes.AESSealedData.fromCombined(row.body), key, {
          additionalData: associatedData(row, encoder),
        });
        return { ...row, body: decoder.decode(opened) };
      } catch {
        await raw.remove(machineId, threadId);
        return undefined;
      }
    },
    async write(row) {
      const sealed = await aes.aesEncryptAsync(encoder.encode(row.body), key, {
        additionalData: associatedData(row, encoder),
      });
      await raw.write({ ...row, body: await sealed.combined("base64") });
    },
  });
  return { store, close: db.close };
}

export async function removeMachineTranscripts(machineId: string): Promise<void> {
  if (Platform.OS === "web") return;
  deleteDatabaseFiles(LEGACY_DATABASE);
  if (!databaseFile(DATABASE).exists) {
    deleteDatabaseFiles(DATABASE);
    return;
  }
  const db = expoSqlDatabase(DATABASE);
  try {
    const store = sqliteTranscriptCacheStore(db);
    await store.ensure();
    await store.removeMachine(machineId);
    await db.run("VACUUM", []);
    const checkpoint = await db.get<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)", []);
    if (checkpoint?.busy) throw new Error("Could not truncate the transcript cache WAL");
  } finally {
    await db.close();
  }
}

export function createTranscriptDisk(store: TranscriptCacheStore, privacy: TranscriptCachePrivacy = privacyConfig) {
  return new TranscriptCache<CachedThread>(store, {
    schema: TRANSCRIPT_SCHEMA,
    enabled: privacy.enabled,
    limits: { maxEntries: privacy.maxEntries, maxBytes: privacy.maxBytes, ttlMs: privacy.ttlMs },
    validate: isCachedThread,
    // A missing native module or a full disk only costs the cache; the app
    // reads the machine as before. The failure is logged (message only, never
    // cached content) so a persistent index failure is diagnosable (#475)
    // instead of a silent repeated eviction skip.
    onError: (error) => {
      console.warn(`[koko cache] transcript cache storage failure: ${error instanceof Error ? error.message : "unknown"}`);
    },
  });
}

/** Saved blocks per thread: a fully browsed long thread keeps its newest turns, from a turn's start. */
export const SAVED_BLOCKS = 400;

/** The part of a thread state that is saved: bounded, without the paging flag. */
export function savedThread(state: ThreadState): CachedThread {
  const { loadingEarlier: _, ...rest } = state;
  if (state.blocks.length <= SAVED_BLOCKS) return rest;
  let start = state.blocks.length - SAVED_BLOCKS;
  const turn = state.blocks[start]!.turnId;
  while (start < state.blocks.length && state.blocks[start]!.turnId === turn) start++;
  if (start >= state.blocks.length) start = state.blocks.length - SAVED_BLOCKS;
  const blocks = state.blocks.slice(start);
  // Earlier rows load again from the machine, from the first one kept.
  return { ...rest, blocks, nextBeforeSeq: blocks[0]!.seq };
}
