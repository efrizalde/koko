// Notes for the connected computer. The runtime attaches the live client on
// every connection: the list loads once the subscription is ready, again after
// each reconnect, and `notes.changed` notifications keep it current in between.
import { useCallback, useSyncExternalStore } from "react";
import {
  NOTES_CHANGED_NOTIFICATION,
  type KokoClient,
  type NoteSummary,
  type NotesChangedNotification,
} from "./protocol";
import {
  METHOD_NOT_FOUND,
  UNDO_MS,
  applyNoteChange,
  sortNotes,
} from "./notesModel";
import { problemModel, type ProblemModel } from "./problems";
import {
  createRefTracker,
  noteMissingRef,
  noteReadCompleted,
  noteReadFailed,
  noteReadStarted,
  noteRefDeleted,
  noteRefPresent,
  noteRefreshQueued,
  noteRefreshUnavailable,
  refFreshness,
  type RefFreshness,
} from "./refFreshness";
import { listCache } from "./listCache";
import { keepAway, listParams, networkTarget, ownerOf, recordList, resetOwners, setOwner, writable, writeClient } from "./federated";

export interface NotesState {
  notes: NoteSummary[];
  loaded: boolean;
  /** The computer's daemon predates notes. */
  unsupported: boolean;
  /** Why the list could not load: the model carries its fix and details; "" is no error. */
  error: ProblemModel | "";
  /** The most recent soft delete, offered as an Undo for a few seconds. `ids` holds every note it removed. */
  undo: { id: string; title: string; ids: string[] } | null;
}
const initial: NotesState = {
  notes: [],
  loaded: false,
  unsupported: false,
  error: "",
  undo: null,
};
let state = initial;
const listeners = new Set<() => void>();
const changeListeners = new Set<(change: NotesChangedNotification) => void>();
let client: KokoClient | null = null;
/** The machine the notes belong to, for the offline copy (`listCache.ts`). */
let machine: string | undefined;
let isCurrent: () => boolean = () => false;
let undoTimer: ReturnType<typeof setTimeout> | undefined;
let loading: Promise<void> | null = null;
/** Which missing note references a fresh list read has confirmed gone (`refFreshness.ts`). */
let refTracker = createRefTracker();
/** A follow-up read is already queued behind the one in flight. */
let freshQueued = false;

function publish(patch: Partial<NotesState>) {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
}
const getState = () => state;

export function getNotes() {
  return state;
}
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
export function useNotes() {
  return useSyncExternalStore(subscribe, getState, getState);
}
/** One note's summary, live. Re-renders only when that note changes. */
export function useNote(id: string | undefined) {
  const get = useCallback(
    () => (id ? state.notes.find((note) => note.id === id) : undefined),
    [id],
  );
  return useSyncExternalStore(subscribe, get, get);
}
/** Whether the list has been read, so a missing note really is gone. */
export function useNotesKnown() {
  const get = useCallback(() => state.loaded && !state.unsupported, []);
  return useSyncExternalStore(subscribe, get, get);
}

/**
 * How a note reference reads: live while its note is in the list, deleted
 * at once when the note carries `deleted_at`, otherwise deleted only once
 * a list read that started after the reference first rendered still lacks
 * it, and pending in between.
 */
export function getNoteRefFreshness(id: string): RefFreshness {
  const note = state.notes.find((n) => n.id === id);
  return refFreshness(refTracker, id, !!note, !!note?.deleted_at);
}
export function useNoteRefFreshness(id: string): RefFreshness {
  const get = useCallback(() => getNoteRefFreshness(id), [id]);
  return useSyncExternalStore(subscribe, get, get);
}

/**
 * A note reference rendered without its note: start one fresh list read for
 * it (shared by every reference to the same id), so a note created on
 * another machine stops looking deleted as soon as the read lands.
 */
export function ensureNoteRefFresh(id: string) {
  const note = state.notes.find((n) => n.id === id);
  if (note && !note.deleted_at) return;
  if (note?.deleted_at) {
    noteRefDeleted(refTracker, id);
    return;
  }
  const { shouldRefresh } = noteMissingRef(refTracker, id);
  if (!shouldRefresh) return;
  if (!client || !networkTarget(client, machine)) {
    noteRefreshUnavailable(refTracker, id);
    return;
  }
  noteRefreshQueued(refTracker, id);
  if (loading) {
    // The read in flight started before this reference rendered, so it
    // cannot confirm the note gone; queue one that starts after it.
    if (!freshQueued) {
      freshQueued = true;
      void loading.then(() => {
        freshQueued = false;
        void loadNotes();
      });
    }
  } else {
    void loadNotes();
  }
}
/** Open editors watch for changes made on other devices. */
export function subscribeNoteChanges(
  fn: (change: NotesChangedNotification) => void,
) {
  changeListeners.add(fn);
  return () => {
    changeListeners.delete(fn);
  };
}

/** Called when the active computer changes: notes never leak across computers. */
export function resetNotes() {
  clearTimeout(undoTimer);
  undoTimer = undefined;
  client = null;
  machine = undefined;
  isCurrent = () => false;
  loading = null;
  refTracker = createRefTracker();
  freshQueued = false;
  resetOwners("notes");
  state = { ...initial };
  listeners.forEach((fn) => fn());
}

/**
 * `machineId` names the computer for the offline copy: until its list answers, the notes it
 * last had show read-only (the screens disable writes while it is away).
 */
export function attachNotes(next: KokoClient, current: () => boolean, machineId?: string) {
  client = next;
  machine = machineId;
  isCurrent = current;
  const cached = state.loaded ? undefined : listCache().get<NoteSummary & { __owner?: string }>(machineId, "notes");
  if (cached) publish({ notes: sortNotes(restoreOwners(cached)), loaded: true });
  next.onNotification(NOTES_CHANGED_NOTIFICATION, (params) => {
    if (!current() || client !== next || !params || typeof params !== "object")
      return;
    const change = params as NotesChangedNotification;
    if (change.purged_id) noteRefDeleted(refTracker, change.purged_id);
    if (change.note)
      if (change.note.deleted_at) noteRefDeleted(refTracker, change.note.id);
      else noteRefPresent(refTracker, change.note.id);
    publish({ notes: applyNoteChange(state.notes, change) });
    saveCopy();
    changeListeners.forEach((fn) => fn(change));
  });
}

function failure(e: unknown) {
  const code = (e as { code?: number } | null)?.code;
  if (code === METHOD_NOT_FOUND)
    return { unsupported: true, error: "" as const };
  return {
    unsupported: false,
    error: problemModel(e, { action: "load your notes" }),
  };
}

/** The offline copy keeps who holds each note, so an away machine's notes stay read-only after a restart. */
function saveCopy() {
  listCache().put(machine, "notes", state.notes.map((note) => ({ ...note, __owner: ownerOf("notes", note.id) })));
}
function restoreOwners(items: (NoteSummary & { __owner?: string })[]): NoteSummary[] {
  return items.map(({ __owner, ...note }) => {
    setOwner("notes", note.id, __owner);
    return note;
  });
}

/**
 * Loads the full list through the network (`federated.ts`): every machine's notes once there are
 * several. Safe to call repeatedly; overlapping calls share one request.
 */
export function loadNotes() {
  const active = client;
  const target = networkTarget(client, machine);
  if (!active || !target) return Promise.resolve();
  if (loading) return loading;
  const readSeq = noteReadStarted(refTracker);
  const request = target.client
    .call("notes.list", listParams())
    .then((result) => {
      if (client !== active || !isCurrent()) return;
      const fresh = result.notes ?? [];
      recordList("notes", fresh.map((note) => note.id), result.federation, target.machineId);
      const notes = sortNotes(keepAway("notes", fresh, state.notes, target.machineId));
      noteReadCompleted(refTracker, readSeq, new Set(notes.map((note) => note.id)));
      publish({
        notes,
        loaded: true,
        unsupported: false,
        error: "",
      });
      saveCopy();
    })
    .catch((e) => {
      if (client !== active || !isCurrent()) return;
      noteReadFailed(refTracker, readSeq);
      publish({ loaded: true, ...failure(e) });
    })
    .finally(() => {
      if (loading === request) loading = null;
    });
  loading = request;
  return request;
}

/** The client to write a note with: the machine that holds it, else the network's (`federated.ts`). */
function need(id?: string | null) {
  return writeClient("notes", id, client, machine);
}
/** The client for a note session's calls (`useNoteSession`). Throws when the note's machine is away. */
export function noteClient(id?: string | null) {
  return need(id);
}
/** A note can be changed now: its machine answers. */
export function noteWritable(id: string | null | undefined) {
  return writable("notes", id, client);
}
/** A note made here lives on the machine that answered. */
function made(note: NoteSummary) {
  setOwner("notes", note.id, networkTarget(client, machine)?.machineId);
  return note;
}
function fold(note: NoteSummary) {
  if (note.deleted_at) noteRefDeleted(refTracker, note.id);
  else noteRefPresent(refTracker, note.id);
  publish({ notes: applyNoteChange(state.notes, { note }) });
  return note;
}

export async function createNote(input: {
  projectId?: string | null;
  title?: string;
  body?: string;
}) {
  const note = await need(null).call("notes.create", {
    scope: input.projectId ? "project" : "global",
    project_id: input.projectId ?? null,
    title: input.title,
    body: input.body,
  });
  fold(made(note));
  return note;
}
export async function pinNote(id: string, pinned: boolean) {
  return fold(await need(id).call("notes.pin", { id, pinned }));
}
export async function moveNote(id: string, projectId: string | null) {
  return fold(
    await need(id).call("notes.move", {
      id,
      scope: projectId ? "project" : "global",
      project_id: projectId,
    }),
  );
}
function offerUndo(ids: string[], title: string) {
  clearTimeout(undoTimer);
  publish({ undo: { id: ids[0]!, title, ids } });
  undoTimer = setTimeout(dismissUndo, UNDO_MS);
}
export async function deleteNote(id: string) {
  const note = fold(await need(id).call("notes.delete", { id }));
  offerUndo([id], note.title);
  return note;
}
/** Moves several notes to Recently deleted with one Undo ("Delete empty notes"). */
export async function deleteNotes(ids: string[]) {
  const done: string[] = [];
  try {
    for (const id of ids) {
      fold(await need(id).call("notes.delete", { id }));
      done.push(id);
    }
  } finally {
    if (done.length) offerUndo(done, "");
  }
}
/** Undoes the last delete, however many notes it removed. */
export async function restoreNotes(ids: string[]) {
  dismissUndo();
  for (const id of ids) fold(await need(id).call("notes.restore", { id }));
}
export function dismissUndo() {
  clearTimeout(undoTimer);
  undoTimer = undefined;
  if (state.undo) publish({ undo: null });
}
export async function restoreNote(id: string) {
  if (state.undo?.id === id) dismissUndo();
  return fold(await need(id).call("notes.restore", { id }));
}
export async function purgeNote(id: string) {
  await need(id).call("notes.purge", { id });
  noteRefDeleted(refTracker, id);
  publish({ notes: applyNoteChange(state.notes, { purged_id: id }) });
}
export async function searchNotes(query: string) {
  return (await need(null).call("notes.search", { query, limit: 50, ...listParams() })).results ?? [];
}
