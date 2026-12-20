// Unsaved file edits (ADE-61). A file tab's text lives here, not in the editor, so it survives switching tabs (only the active
// tab of a group is mounted). One buffer per file: a project file shown in two groups, or in two threads' tabs, is one buffer.
// Listeners hear only state changes (dirty, saving, a conflict), never keystrokes: the text itself is read on demand.
import { asError, errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { useSyncExternalStore } from 'react'
import type { FilesReadResult } from '../../../../packages/koko-client/src/types.ts'
import { flush as flushPersist, load, save } from '../shell/persist.ts'
import { getState, ownProjectId, requireProjectClient, requireThreadClient } from '../state.ts'

/** Where a file is read and saved: a project (`files.*`) or a thread's workspace (`threads.files.*`). */
/** A project root names the thread that shows it (`threadId`), so its RPCs reach the machine that owns the project. */
export type FileRoot = { projectId: string; threadId?: string } | { threadId: string }
export const bufferOwner = (root: FileRoot) => 'projectId' in root ? `p:${root.projectId}` : `t:${root.threadId}`
export const bufferKey = (root: FileRoot, path: string) => `${bufferOwner(root)}\0${path}`

/** Largest file the editor opens for editing (the daemon's write limit and the syntax limit). */
export const EDITABLE_BYTES = 2 * 1024 * 1024

export interface FileBuffer {
  root: FileRoot
  path: string
  /** The text on disk this buffer is based on (what Save compares against). */
  base: string
  /** The disk version `base` came from; a save sends it so a newer file on disk is never overwritten silently. */
  version: string | null
  text: string
  dirty: boolean
  saving: boolean
  /** The file changed on disk while there were unsaved edits. */
  conflict: { content: string; version: string | null; encoding: string | null } | null
  /** The legacy encoding the file was read in; a save writes it back in that encoding. Null is UTF-8. */
  encoding: string | null
  /** A save failed: `text` holds characters `encoding` cannot represent. The notice offers converting to UTF-8;
   * editing past that text re-arms saving, so the prompt never loops. */
  convertPrompt: { encoding: string; text: string } | null
  /** The file is gone from disk (a checkout that deletes it, #591): edits are kept, never saved over the move. */
  gone: boolean
  /** The save that failed, as caught, so its words come from `describeProblem` (`ErrorLine`). */
  error: Error | null
  /** The edits came back from the kept local copy after a crash or kill, not from typing in this session. */
  restored?: boolean
}

const buffers = new Map<string, FileBuffer>()
// Disk versions this buffer has moved past (a save landed, a checkout was adopted, a conflict was
// settled). A read that started before that move can still land after it — the 2 s poll racing a
// save is the usual shape — and its version names the old disk, so adopting it would revert the
// saved text or raise a false conflict against it. Versions carry mtime, size, inode and ctime,
// so a version the buffer left behind never names the disk again; a later external change always
// arrives under a new version and is still adopted. Only the recent few matter: a stale read is
// one already in flight.
const supersededVersions = new Map<string, string[]>()
const SUPERSEDED_KEPT = 16
function noteSuperseded(key: string, version: string | null | undefined) {
  if (!version) return
  const kept = supersededVersions.get(key) ?? []
  if (kept.includes(version)) return
  kept.push(version)
  if (kept.length > SUPERSEDED_KEPT) kept.splice(0, kept.length - SUPERSEDED_KEPT)
  supersededVersions.set(key, kept)
}
const listeners = new Set<() => void>()
let generation = 0
const emit = () => { generation++; for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
/** Hear every buffer state change (dirty, saving, conflict, error, gone); read the buffer with `getBuffer`. Autosave listens here. */
export const subscribeBuffers = subscribe
const textListeners = new Set<(key: string) => void>()
/** Hear every text change, keystrokes included (`setBufferText`); state listeners above still hear only state changes. */
export function onBufferText(listener: (key: string) => void) {
  textListeners.add(listener)
  return () => { textListeners.delete(listener) }
}

// Kept copies of unsaved edits, so a crash or kill does not lose them. One record in the
// per-environment UI store (`shell/persist.ts`, local to this device, never sent anywhere):
// buffer key to the unsaved text, the disk version it was based on, and when it was written.
// Bounded: at most DRAFT_KEEP copies and DRAFT_TOTAL_BYTES of text, oldest dropped first, and
// copies older than DRAFT_MAX_AGE_MS are pruned when the record is first read. A copy clears
// when its buffer is saved or discarded; identical text on reopen clears it too.
const DRAFT_STORE_KEY = 'koko.fileDrafts'
const DRAFT_KEEP = 20
const DRAFT_TOTAL_BYTES = 8 * 1024 * 1024
const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
const DRAFT_WRITE_MS = 300
interface KeptDraft { text: string; baseVersion: string | null; at: number }
let draftsPruned = false
function readDrafts(): Record<string, KeptDraft> {
  const raw = load<Record<string, KeptDraft>>(DRAFT_STORE_KEY, {})
  const drafts: Record<string, KeptDraft> = {}
  for (const [key, draft] of Object.entries(raw ?? {})) {
    if (draft && typeof draft.text === 'string' && typeof draft.at === 'number') drafts[key] = draft
  }
  if (!draftsPruned) {
    draftsPruned = true
    const cutoff = Date.now() - DRAFT_MAX_AGE_MS
    const fresh = Object.fromEntries(Object.entries(drafts).filter(([, draft]) => draft.at >= cutoff))
    if (Object.keys(fresh).length !== Object.keys(drafts).length) save(DRAFT_STORE_KEY, fresh)
    return fresh
  }
  return drafts
}
function writeDrafts(drafts: Record<string, KeptDraft>) {
  const entries = Object.entries(drafts).sort((a, b) => b[1].at - a[1].at)
  const kept: Record<string, KeptDraft> = {}
  let bytes = 0
  for (const [key, draft] of entries) {
    if (Object.keys(kept).length >= DRAFT_KEEP) break
    bytes += draft.text.length
    if (bytes > DRAFT_TOTAL_BYTES && Object.keys(kept).length) break
    kept[key] = draft
  }
  save(DRAFT_STORE_KEY, kept)
}
/** Keep the buffer's unsaved text locally, or drop its copy when it is clean. */
function keepDraft(key: string) {
  const buffer = buffers.get(key)
  if (!buffer) return
  const drafts = readDrafts()
  if (!buffer.dirty || buffer.text.length > EDITABLE_BYTES) {
    if (key in drafts) { delete drafts[key]; writeDrafts(drafts) }
    return
  }
  // A conflicted buffer keeps the version its edits were based on, so reopening after a crash
  // raises the same conflict instead of quietly treating the newer disk text as the base. A
  // restored conflict already carries the disk version, so its stored base is the one to keep.
  const baseVersion = buffer.conflict && buffer.conflict.version === buffer.version
    ? drafts[key]?.baseVersion ?? buffer.version
    : buffer.version
  drafts[key] = { text: buffer.text, baseVersion, at: Date.now() }
  writeDrafts(drafts)
}
function clearDraft(key: string, flushNow = false) {
  const drafts = readDrafts()
  if (key in drafts) { delete drafts[key]; writeDrafts(drafts) }
  // Discarding is final: write it through now, so a crash right after cannot bring the edits back.
  if (flushNow) flushPersist()
}
// Typing pauses briefly before the copy is written, so a large file is not serialized per keystroke.
let draftTimer: ReturnType<typeof setTimeout> | undefined
const draftPending = new Set<string>()
function scheduleDraft(key: string) {
  draftPending.add(key)
  clearTimeout(draftTimer)
  draftTimer = setTimeout(flushDrafts, DRAFT_WRITE_MS)
}
/** Write every pending kept copy now, through to disk. */
export function flushDrafts() {
  clearTimeout(draftTimer)
  draftTimer = undefined
  for (const key of draftPending) keepDraft(key)
  draftPending.clear()
  flushPersist()
}

export const getBuffer = (key: string) => buffers.get(key)
/** Re-renders when any buffer's state changes; read the buffer itself with `getBuffer`. */
export function useBufferState(key: string | null) {
  useSyncExternalStore(subscribe, () => generation)
  return key ? buffers.get(key) : undefined
}
/** Whether a buffer has unsaved edits. Re-renders only when that answer changes. */
export function useBufferDirty(key: string | null): boolean {
  return useSyncExternalStore(subscribe, () => !!key && !!buffers.get(key)?.dirty)
}
/** The keys of every buffer with unsaved edits, as one string (a stable snapshot). */
export function useDirtyKeys(): string {
  return useSyncExternalStore(subscribe, () => [...buffers.values()].filter((b) => b.dirty).map((b) => bufferKey(b.root, b.path)).join('\n'))
}

/** The keys of every buffer with unsaved edits (closing the window asks about them). */
export const dirtyBufferKeys = () => [...buffers.entries()].filter(([, buffer]) => buffer.dirty).map(([key]) => key)

/** What a file tab's close slot says about its save: spinning while a save or an explicit reload is in flight, then a brief check. Kept beside the buffers, not on one, so a reload that discards its buffer first still reads on the tab. */
export type FileTabActivity = 'saving' | 'reloading' | 'saved'
const activity = new Map<string, FileTabActivity>()
const savedTimers = new Map<string, ReturnType<typeof setTimeout>>()
export const SAVED_CHECK_MS = 1800
function setActivity(key: string, next: FileTabActivity | null) {
  const timer = savedTimers.get(key)
  if (timer) { clearTimeout(timer); savedTimers.delete(key) }
  if ((activity.get(key) ?? null) === next) return
  if (next) activity.set(key, next); else activity.delete(key)
  emit()
}
function noteSaved(key: string) {
  setActivity(key, 'saved')
  savedTimers.set(key, setTimeout(() => { savedTimers.delete(key); if (activity.get(key) === 'saved') setActivity(key, null) }, SAVED_CHECK_MS))
}
export const fileTabActivity = (key: string | null): FileTabActivity | null => (key ? activity.get(key) ?? null : null)
/** An explicit reload (the error retry, discarding a deleted file's edits) is reading the file again. The 2 s disk poll is not one: it stays silent. */
export function noteFileReloading(key: string, reloading: boolean) {
  if (reloading) setActivity(key, 'reloading')
  else if (activity.get(key) === 'reloading') setActivity(key, null)
}
/** Every buffer's tab activity as one string (a stable snapshot), `status\0key` per line. */
export function useFileTabActivities(): string {
  return useSyncExternalStore(subscribe, () => [...activity.entries()].map(([key, status]) => `${status}\0${key}`).join('\n'))
}
export function parseFileTabActivities(snapshot: string): Map<string, FileTabActivity> {
  const parsed = new Map<string, FileTabActivity>()
  for (const line of snapshot.split('\n')) {
    const at = line.indexOf('\0')
    if (at > 0) parsed.set(line.slice(at + 1), line.slice(0, at) as FileTabActivity)
  }
  return parsed
}

/**
 * The buffer for a read, created from it the first time. A kept copy of unsaved edits from an
 * earlier session comes back here: identical text restores nothing, a disk version the edits
 * were based on restores them as unsaved, and a disk version that moved on since raises the
 * usual conflict, so neither version is overwritten before the reader picks Overwrite or Reload.
 */
export function openBuffer(root: FileRoot, path: string, file: FilesReadResult): FileBuffer {
  const key = bufferKey(root, path)
  const existing = buffers.get(key)
  if (existing) return existing
  const created: FileBuffer = { root, path, base: file.content, version: file.version ?? null, text: file.content, dirty: false, saving: false, conflict: null, gone: false, error: null, encoding: file.encoding ?? null, convertPrompt: null }
  const draft = readDrafts()[key]
  if (draft) {
    if (draft.text === file.content) clearDraft(key)
    else if (draft.baseVersion === created.version) Object.assign(created, { text: draft.text, dirty: true, restored: true })
    else Object.assign(created, { text: draft.text, dirty: true, restored: true, conflict: { content: file.content, version: created.version, encoding: file.encoding ?? null } })
  }
  discarded.delete(key)
  buffers.set(key, created)
  emit()
  return created
}

function patch(key: string, next: Partial<FileBuffer>) {
  const buffer = buffers.get(key)
  if (!buffer) return
  // Moving to a new disk version (or settling a conflict without taking its version, as an
  // overwrite does) retires the version left behind, so a stale read of it is ignored.
  if (next.version !== undefined && next.version !== buffer.version) noteSuperseded(key, buffer.version)
  if (next.conflict === null && buffer.conflict && buffer.conflict.version !== (next.version ?? buffer.version)) noteSuperseded(key, buffer.conflict.version)
  if (next.conflict && buffer.conflict && next.conflict.version !== buffer.conflict.version) noteSuperseded(key, buffer.conflict.version)
  const dirty = next.dirty ?? buffer.dirty
  Object.assign(buffer, next, { dirty })
  emit()
}

/** Typing: records the text; state listeners hear only dirty/clean turns, text listeners hear every change. */
export function setBufferText(key: string, text: string) {
  const buffer = buffers.get(key)
  if (!buffer) return
  buffer.text = text
  if (activity.get(key) === 'saved' && text !== buffer.base) setActivity(key, null)
  const dirty = text !== buffer.base
  if (dirty !== buffer.dirty) { buffer.dirty = dirty; emit() }
  scheduleDraft(key)
  for (const listener of textListeners) listener(key)
}

/**
 * A fresh read of the file. A clean buffer follows the disk (returns the text to show); a dirty one keeps its edits and records a
 * conflict, unless the disk still holds the same text it was based on.
 */
export function adoptRead(key: string, file: FilesReadResult): string | null {
  const buffer = buffers.get(key)
  if (!buffer || file.unchanged || file.binary || file.truncated) return null
  const version = file.version ?? null
  // A read of a version the buffer already moved past started before that move (a poll racing
  // our own save): it describes the old disk, never a new external change.
  if (version && version !== buffer.version && supersededVersions.get(key)?.includes(version)) return null
  if (file.content === buffer.base) {
    if (version !== buffer.version || buffer.gone || (file.encoding ?? null) !== buffer.encoding) patch(key, { version, conflict: null, gone: false, encoding: file.encoding ?? null })
    return null
  }
  if (!buffer.dirty || file.content === buffer.text) {
    patch(key, { base: file.content, version, text: file.content, dirty: false, conflict: null, gone: false, encoding: file.encoding ?? null, convertPrompt: null, restored: false })
    clearDraft(key)
    return file.content
  }
  if (buffer.conflict?.version !== version || buffer.gone) patch(key, { conflict: { content: file.content, version, encoding: file.encoding ?? null }, gone: false })
  return null
}

/** The file left the disk (a checkout move deleted it): keep any edits and mark the buffer gone, so
 * autosave and save stay off until it returns or the edits are discarded. A returning file clears
 * this through `adoptRead`, as a conflict when the edits no longer match what came back. */
export function noteGone(key: string) {
  const buffer = buffers.get(key)
  if (buffer && !buffer.gone) patch(key, { gone: true, conflict: null })
}

/** "Reload": take the disk's text, dropping the unsaved edits. Returns the text to show. */
export function reloadBuffer(key: string): string | null {
  const conflict = buffers.get(key)?.conflict
  if (!conflict) return null
  patch(key, { base: conflict.content, version: conflict.version, text: conflict.content, dirty: false, conflict: null, gone: false, error: null, encoding: conflict.encoding, convertPrompt: null, restored: false })
  clearDraft(key, true)
  return conflict.content
}

/** Keep the edits against the newer file on disk; the next save replaces it. Overwrite saves at once. */
export function keepMine(key: string) {
  const buffer = buffers.get(key)
  if (!buffer?.conflict) return
  patch(key, { base: buffer.conflict.content, version: buffer.conflict.version, dirty: buffer.text !== buffer.conflict.content, conflict: null, gone: false, error: null, encoding: buffer.conflict.encoding })
  keepDraft(key)
}

/** "Overwrite": the explicit conflict action — keep the edits and save them over the newer file now. */
export async function overwriteBuffer(key: string): Promise<boolean> {
  keepMine(key)
  return saveBuffer(key)
}

/** Buffers a thread's editor tabs can hold: its workspace files and its project's files. */
export function bufferKeysForThread(threadId: string): string[] {
  const projectId = getState().threads.find((t) => t.id === threadId)?.project_id
  return [...buffers.entries()]
    .filter(([, buffer]) => 'threadId' in buffer.root && !('projectId' in buffer.root)
      ? buffer.root.threadId === threadId
      : !!projectId && 'projectId' in buffer.root && buffer.root.projectId === projectId)
    .map(([key]) => key)
}

/** The client and the project id as that machine knows it (a thread's project row is the merged one for threads of other machines). */
function route(root: { projectId: string; threadId?: string }) {
  const thread = root.threadId ? getState().threads.find(t => t.id === root.threadId) : undefined
  return { client: thread ? requireThreadClient(thread.id) : requireProjectClient(root.projectId), projectId: thread ? ownProjectId(thread) : root.projectId }
}

// async: an offline machine rejects instead of throwing at the caller.
export async function readFile(root: FileRoot, path: string, ifVersion?: string | null, encoding?: string): Promise<FilesReadResult> {
  const if_version = ifVersion ?? undefined
  if ('projectId' in root) { const { client, projectId } = route(root); return client.call('files.read', { project_id: projectId, path, max_bytes: EDITABLE_BYTES, if_version, encoding }) }
  return requireThreadClient(root.threadId).call('threads.files.read', { thread_id: root.threadId, path, max_bytes: EDITABLE_BYTES, if_version, encoding })
}

const CONFLICT = -32004
// One write per buffer at a time. A save asked for while another is in flight (⌘S or a tab close behind an
// autosave) waits for it, then writes again if the text moved on, so its caller hears its own success or
// failure instead of a silent false. Discarding drops a queued save; a write already sent cannot be unsent,
// but its completion never resurrects the buffer.
const inFlight = new Map<string, Promise<boolean>>()
const discarded = new Set<string>()
export async function saveBuffer(key: string, convertToUtf8 = false): Promise<boolean> {
  const running = inFlight.get(key)
  if (running) {
    await running.catch(() => false)
    if (discarded.has(key)) return false
    const buffer = buffers.get(key)
    if (!buffer || buffer.conflict || buffer.gone) return false
    if (!buffer.dirty) return !buffer.error
    return saveBuffer(key, convertToUtf8)
  }
  const attempt = writeBuffer(key, convertToUtf8)
  inFlight.set(key, attempt)
  try { return await attempt } finally { if (inFlight.get(key) === attempt) inFlight.delete(key) }
}

/** ⌘S. A file that changed on disk since the buffer's version is not overwritten: the conflict bar offers Reload / Overwrite. */
async function writeBuffer(key: string, convertToUtf8 = false): Promise<boolean> {
  const buffer = buffers.get(key)
  if (!buffer || buffer.conflict || buffer.gone) return false
  if (!buffer.dirty) return !buffer.error
  // The convert notice is already asking about exactly this text; only an
  // edit (or the explicit Convert action) tries again.
  if (!convertToUtf8 && buffer.convertPrompt?.text === buffer.text) return false
  const text = buffer.text
  setActivity(key, 'saving')
  patch(key, { saving: true, error: null })
  const params = { path: buffer.path, content: text, expected_version: buffer.version ?? undefined, encoding: buffer.encoding ?? undefined, convert_to_utf8: convertToUtf8 || undefined }
  try {
    const saved = 'projectId' in buffer.root
      ? await route(buffer.root).client.call('files.write', { project_id: route(buffer.root).projectId, ...params })
      : await requireThreadClient(buffer.root.threadId).call('threads.files.write', { thread_id: buffer.root.threadId, ...params })
    const now = buffers.get(key)
    const stillDirty = !!now && now.text !== text
    patch(key, { saving: false, base: text, version: saved.version, gone: false, dirty: stillDirty, encoding: convertToUtf8 ? null : buffer.encoding, convertPrompt: null, restored: stillDirty ? buffer.restored : false })
    // Saved (autosave included): the kept copy goes, or follows the edits typed during the save.
    if (now) keepDraft(key)
    // Typed during the save: the dot is the truth again, no check. A discarded buffer gets neither.
    if (now && !stillDirty) noteSaved(key); else setActivity(key, null)
    return true
  } catch (error) {
    if ((error as { code?: number }).code === CONFLICT || /changed on disk/.test(errorMessage(error))) {
      setActivity(key, null)
      patch(key, { saving: false })
      try {
        const file = await readFile(buffer.root, buffer.path)
        patch(key, { conflict: { content: file.content, version: file.version ?? null, encoding: file.encoding ?? null } })
      } catch { patch(key, { error: Object.assign(new Error('The file changed on disk. Reload it to see the new version.'), { data: { problem: { kind: 'conflict', detail: errorMessage(error), retryable: true } } }) }) }
      return false
    }
    setActivity(key, null)
    const unrepresentable = /cannot be saved in ([^.]+)\./.exec(errorMessage(error))
    if (unrepresentable) {
      // The convert notice is the failure notice; no error line duplicates it.
      patch(key, { saving: false, error: null, convertPrompt: { encoding: unrepresentable[1], text } })
      return false
    }
    patch(key, { saving: false, error: asError(error) })
    return false
  }
}

/** Close without saving ("Don't save"): the buffer goes; the next open reads the file again. A queued save drops. */
export function discardBuffer(key: string) {
  setActivity(key, null)
  discarded.add(key)
  draftPending.delete(key)
  clearDraft(key, true)
  if (buffers.delete(key)) emit()
}

// Clean buffers of closed or hidden tabs are kept for the last few files, so switching back shows the editor at once.
const KEEP_CLEAN = 8
const released: string[] = []
/** The tab stopped showing this buffer. A dirty buffer always stays; clean ones beyond the last few go. */
export function releaseBuffer(key: string) {
  const index = released.indexOf(key)
  if (index >= 0) released.splice(index, 1)
  released.push(key)
  let removed = false
  while (released.length > KEEP_CLEAN) {
    const oldest = released.shift()!
    if (buffers.get(oldest)?.dirty) continue
    removed = buffers.delete(oldest) || removed
  }
  if (removed) emit()
}
