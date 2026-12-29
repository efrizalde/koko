// Koko Pals on the phone (#248): the computer's Pals, read with `pals.list` on every (re)subscription and again on each
// `pals.changed`, so a Pal made, renamed or paused anywhere shows here. A computer from before Pals answers "method not
// found": the store then says unsupported and every Pals surface stays quietly absent. Memory edits go through
// `memory.*`; `memory.changed` reaches open memory screens through `subscribeMemoryChanges`.
import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  MEMORY_CHANGED_NOTIFICATION,
  PALS_CHANGED_NOTIFICATION,
  type KokoClient,
  type MemoryChangedNotification,
  type MemoryEntry,
  type MemoryEntrySummary,
  type MemoryScope,
  type MemorySearchHit,
  type Pal,
  type PalLifecycleAction,
  type PalPreset,
  type PalsCreateParams,
  type PalsUpdateParams,
} from "./protocol";
import { problemModel, type ProblemModel } from "./problems";
import { METHOD_NOT_FOUND, palForThread, palThreadIds } from "./palsModel";
import { recordRecentPalIds } from "./composerDraftModel";
import { onClientAttach, onEnvironmentReset, onSubscriptionReady, rpc } from "./runtime";
import { attachLate } from "./lateAttach";

export interface PalsState {
  pals: Pal[];
  presets: PalPreset[];
  loaded: boolean;
  /** null until the first read answers; false on a computer from before Pals. */
  supported: boolean | null;
  error: ProblemModel | "";
  /** Every thread of every Pal, kept out of the ordinary thread lists. */
  threadIds: ReadonlySet<string>;
}

const initial: PalsState = { pals: [], presets: [], loaded: false, supported: null, error: "", threadIds: new Set() };
let state = initial;
let recentMentionPalIds: string[] = [];
const pendingReplyConsultations = new Map<string, string>();
const listeners = new Set<() => void>();
const memoryListeners = new Set<(change: MemoryChangedNotification) => void>();
let generation = 0;
let loading: Promise<void> | null = null;
let again = false;

function publish(patch: Partial<PalsState>) {
  const pals = patch.pals ?? state.pals;
  state = { ...state, ...patch, ...(patch.pals ? { threadIds: palThreadIds(pals) } : {}) };
  listeners.forEach((fn) => fn());
}
// Pals are read only while a screen shows them (the sidebar, a list or a Pal page), so a
// connection with nothing on screen sends no Pals calls.
const subscribe = (fn: () => void) => {
  const first = listeners.size === 0;
  listeners.add(fn);
  if (first && !state.loaded && !loading) void loadPals();
  return () => void listeners.delete(fn);
};
const read = () => state;

function attach(client: KokoClient, isCurrent: () => boolean) {
  client.onNotification(PALS_CHANGED_NOTIFICATION, () => {
    if (isCurrent()) void loadPals();
  });
  client.onNotification(MEMORY_CHANGED_NOTIFICATION, (params) => {
    if (!isCurrent() || !params || typeof params !== "object") return;
    const change = params as MemoryChangedNotification;
    memoryListeners.forEach((fn) => fn(change));
  });
}
onClientAttach(attach);
onSubscriptionReady(() => {
  if (listeners.size > 0) void loadPals();
});
onEnvironmentReset(() => {
  generation++;
  loading = null;
  again = false;
  avatars.clear();
  avatarLoads.clear();
  recentMentionPalIds = [];
  pendingReplyConsultations.clear();
  state = { ...initial, threadIds: new Set() };
  listeners.forEach((fn) => fn());
  avatarListeners.forEach((fn) => fn());
});

/** Read the list again. Overlapping calls share one read, and a change during it gets one follow-up read. */
export function loadPals(): Promise<void> {
  if (loading) {
    again = true;
    return loading;
  }
  const token = generation;
  const request = rpc("pals.list", {})
    .then((result) => {
      if (token !== generation) return;
      publish({ pals: result.pals ?? [], presets: result.presets ?? [], loaded: true, supported: true, error: "" });
    })
    .catch((e) => {
      if (token !== generation) return;
      if ((e as { code?: number } | null)?.code === METHOD_NOT_FOUND) publish({ pals: [], presets: [], loaded: true, supported: false, error: "" });
      else publish({ loaded: true, error: problemModel(e, { action: "load your Pals" }) });
    })
    .finally(() => {
      if (loading !== request) return;
      loading = null;
      if (again && token === generation) {
        again = false;
        void loadPals();
      }
    });
  loading = request;
  return request;
}

export function usePals() {
  return useSyncExternalStore(subscribe, read, read);
}

export function getPals() {
  return state;
}

/** One Pal, live. */
export function usePal(id: string | undefined) {
  const get = useCallback(() => (id ? state.pals.find((pal) => pal.id === id) : undefined), [id]);
  return useSyncExternalStore(subscribe, get, get);
}

/** The Pal a thread belongs to, live. */
export function usePalForThread(threadId: string | undefined) {
  const get = useCallback(() => palForThread(state.pals, threadId), [threadId]);
  return useSyncExternalStore(subscribe, get, get);
}

/** The threads the ordinary lists leave out. */
export function usePalThreadIds(): ReadonlySet<string> {
  const get = useCallback(() => state.threadIds, []);
  return useSyncExternalStore(subscribe, get, get);
}

function put(pal: Pal) {
  const exists = state.pals.some((item) => item.id === pal.id);
  publish({ pals: exists ? state.pals.map((item) => (item.id === pal.id ? pal : item)) : [...state.pals, pal] });
  return pal;
}

/** Open a Pal's one conversation: the daemon names its canonical thread (making it the first time). */
export async function openPal(palId: string): Promise<string> {
  const result = await rpc("pals.open", { pal_id: palId });
  put(result.pal);
  return result.thread_id;
}

export async function createPal(params: PalsCreateParams): Promise<Pal> {
  return put(await rpc("pals.create", params));
}

/** Save changed fields against the version the editor started from; a stale version is refused with a conflict. */
export async function updatePal(params: PalsUpdateParams): Promise<Pal> {
  return put(await rpc("pals.update", params));
}

/** The Pal as the computer has it now. */
export async function refreshPal(palId: string): Promise<Pal> {
  return put(await rpc("pals.get", { pal_id: palId }));
}

export async function setPalFlags(palId: string, flags: { pinned?: boolean; hidden?: boolean }): Promise<Pal> {
  return put(await rpc("pals.set_flags", { pal_id: palId, ...flags }));
}

export async function palLifecycle(palId: string, action: PalLifecycleAction): Promise<Pal> {
  return put(await rpc("pals.lifecycle", { pal_id: palId, action }));
}

export async function duplicatePal(palId: string): Promise<Pal> {
  return put(await rpc("pals.duplicate", { pal_id: palId }));
}

/** Delete a Pal and its memory; `keepThreads` leaves its conversations as ordinary threads. */
export async function deletePal(palId: string, keepThreads: boolean): Promise<void> {
  await rpc("pals.delete", { pal_id: palId, confirm: true, keep_threads: keepThreads });
  publish({ pals: state.pals.filter((pal) => pal.id !== palId) });
}

// ---- uploaded avatars, cached by revision ----

const avatars = new Map<string, string>();
const avatarLoads = new Map<string, Promise<void>>();
const avatarListeners = new Set<() => void>();
const avatarKey = (palId: string, revision: number) => `${palId}:${revision}`;

function loadAvatar(palId: string, revision: number) {
  const key = avatarKey(palId, revision);
  if (avatars.has(key) || avatarLoads.has(key)) return;
  const token = generation;
  const request = rpc("pals.avatar.get", { pal_id: palId })
    .then((image) => {
      if (token !== generation) return;
      // An older revision of the same Pal is no longer drawn anywhere.
      for (const old of [...avatars.keys()]) if (old.startsWith(`${palId}:`)) avatars.delete(old);
      avatars.set(avatarKey(palId, image.revision), `data:${image.mime};base64,${image.data_base64}`);
      avatarListeners.forEach((fn) => fn());
    })
    .catch(() => {
      // The initial stands in for an image that can't be read.
    })
    .finally(() => avatarLoads.delete(key));
  avatarLoads.set(key, request);
}

/** The data URI of a Pal's uploaded avatar at `revision`, loading it once; undefined until it arrives. */
export function usePalAvatarImage(palId: string, revision: number | null): string | undefined {
  const sub = useCallback((fn: () => void) => {
    avatarListeners.add(fn);
    return () => void avatarListeners.delete(fn);
  }, []);
  const get = useCallback(() => (revision == null ? undefined : avatars.get(avatarKey(palId, revision))), [palId, revision]);
  const uri = useSyncExternalStore(sub, get, get);
  useEffect(() => {
    if (revision != null && !uri) loadAvatar(palId, revision);
  }, [palId, revision, uri]);
  return uri;
}

// ---- memory ----

/** Open memory screens hear `memory.changed` here. */
export function subscribeMemoryChanges(fn: (change: MemoryChangedNotification) => void) {
  memoryListeners.add(fn);
  return () => void memoryListeners.delete(fn);
}

export async function listMemory(scope: MemoryScope): Promise<MemoryEntrySummary[]> {
  return (await rpc("memory.list", { scope })).entries ?? [];
}

export async function searchMemory(scope: MemoryScope, query: string): Promise<MemorySearchHit[]> {
  return (await rpc("memory.search", { scope, query, limit: 30 })).hits ?? [];
}

export async function readMemory(scope: MemoryScope, name: string): Promise<MemoryEntry> {
  return rpc("memory.read", { scope, name });
}

/** Save an edit made on an entry opened at `expectedUpdatedAt`; a later change is a conflict unless `force`. */
export async function updateMemory(
  scope: MemoryScope,
  name: string,
  edit: { title: string; body: string },
  expectedUpdatedAt: string | null,
  force = false,
): Promise<MemoryEntry> {
  return rpc("memory.update", { scope, name, ...edit, expected_updated_at: expectedUpdatedAt, ...(force ? { force: true } : {}) });
}

export async function deleteMemory(scope: MemoryScope, name: string, expectedUpdatedAt: string | null, force = false): Promise<void> {
  await rpc("memory.delete", { scope, name, expected_updated_at: expectedUpdatedAt, ...(force ? { force: true } : {}) });
}

// A screen may import this store after the computer connected: adopt the live client then.
attachLate(attach, () => void loadPals());

export async function updateHeartbeat(pal: Pal, action: import("./protocol").HeartbeatAction) {
  return put(await rpc("pals.heartbeat", { pal_id: pal.id, revision: pal.heartbeat?.revision ?? 0, ...action }));
}

// ---- thread Pal mentions & consultations ----

/** Record Pal IDs that were just tagged in a regular thread, most recent first. */
export function recordRecentPalMentions(palIds: readonly string[]) {
  if (!palIds.length) return;
  recentMentionPalIds = recordRecentPalIds(recentMentionPalIds, palIds);
}

/** Recently tagged Pal IDs, most recent first, for tie-breaking the `@` picker. */
export function getRecentMentionPalIds(): readonly string[] {
  return recentMentionPalIds;
}

/** Track the consultation a thread's next Pal mention message is replying to. */
export function setPendingReplyConsultation(threadId: string, consultationId: string | null) {
  if (!consultationId) pendingReplyConsultations.delete(threadId);
  else pendingReplyConsultations.set(threadId, consultationId);
}

/** Read and clear the pending reply-to consultation for a thread when sending. */
export function takePendingReplyConsultation(threadId: string): string | null {
  const id = pendingReplyConsultations.get(threadId) ?? null;
  pendingReplyConsultations.delete(threadId);
  return id;
}

/** Stop one active Pal consultation, or all active consultations on the thread. */
export async function stopPalConsultation(threadId: string, consultationId?: string) {
  return rpc("threads.pal.stop", {
    thread_id: threadId,
    ...(consultationId ? { consultation_id: consultationId } : {}),
  });
}

/** Retry a failed or stopped Pal consultation. */
export async function retryPalConsultation(threadId: string, consultationId: string) {
  return rpc("threads.pal.retry", {
    thread_id: threadId,
    consultation_id: consultationId,
  });
}
