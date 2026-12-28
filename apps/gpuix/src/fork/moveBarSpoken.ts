// What a screen reader hears for a thread move (`MoveBar.tsx`). One live
// region lives in the app shell, outside every pane: two panes showing the
// same thread cannot speak a banner transition twice, and a force retry
// from the failure toast still speaks after the bar has unmounted.
//
// Speech is claimed per move operation. A banner transition speaks once
// while that operation is on screen, a keep speaks at press, and its
// result speaks once through the shell or its toast. Claimed entries
// live only while a bar is mounted or a keep is running. One latest
// operation tombstone per source and thread stays behind, with the target
// and operation as its value, so a stale toast cannot revive a superseded
// operation after its bar unmounts, even when the newer move went to a
// different machine.
export interface MoveBarKeep {
  machineName: string
  force: boolean
}

export interface MoveBarEntry {
  keep: MoveBarKeep | null
}

interface StoredEntry extends MoveBarEntry {
  tombstoneKey: string
  operationKey: string
  mounts: number
  claimed: Set<string>
}

export interface MoveBarAnnouncement {
  text: string
  sequence: number
}

const entries = new Map<string, StoredEntry>()
const latestOperation = new Map<string, string>()
const listeners = new Set<() => void>()
let announcement: MoveBarAnnouncement = { text: '', sequence: 0 }

const notify = () => { for (const listener of [...listeners]) listener() }

function announce(text: string) {
  announcement = { text, sequence: announcement.sequence + 1 }
}

function parseKey(key: string): { tombstoneKey: string; operationKey: string } {
  const sourceEnd = key.indexOf('\0')
  const threadEnd = key.indexOf('\0', sourceEnd + 1)
  return { tombstoneKey: key.slice(0, threadEnd), operationKey: key.slice(threadEnd + 1) }
}

function ensureEntry(key: string, authoritative = false): StoredEntry | null {
  const { tombstoneKey, operationKey } = parseKey(key)
  const latest = latestOperation.get(tombstoneKey)
  // A mounted bar carries the thread's current operation and advances the
  // epoch. A toast action only carries its press-time operation, so it
  // cannot revive an operation a newer operation has superseded. The
  // tombstone is keyed by source and thread only, so a newer move to
  // another machine supersedes the stale toast too. The daemon also
  // checks the pinned operation, for a newer move no bar ever showed.
  if (!authoritative && latest !== undefined && latest !== operationKey) return null
  latestOperation.set(tombstoneKey, operationKey)
  let entry = entries.get(key)
  if (!entry) {
    entry = { tombstoneKey, operationKey, mounts: 0, keep: null, claimed: new Set() }
    entries.set(key, entry)
  }
  return entry
}

function replaceEntry(key: string, entry: StoredEntry) {
  entries.set(key, entry)
}

function forgetIfIdle(key: string) {
  const entry = entries.get(key)
  if (!entry || entry.mounts > 0 || entry.keep) return
  entries.delete(key)
  // Keep the latest-operation tombstone. It is one small key per source
  // and thread, overwritten by the next mounted operation.
}

/** Identity for one move: source machine, thread, target machine, operation. */
export function moveBarKey(sourceMachineId: string | undefined, threadId: string, targetMachineId: string, operationId: string): string {
  return `${sourceMachineId ?? ''}\0${threadId}\0${targetMachineId}\0${operationId}`
}

export function subscribeMoveBar(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function moveBarEntry(key: string): MoveBarEntry | null {
  return entries.get(key) ?? null
}

export function moveBarAnnouncement(): MoveBarAnnouncement {
  return announcement
}

/** Keep this operation's claimed transitions while any pane shows its bar. */
export function mountMoveBar(key: string): () => void {
  const entry = ensureEntry(key, true)
  if (!entry) return () => {}
  replaceEntry(key, { ...entry, mounts: entry.mounts + 1 })
  let mounted = true
  return () => {
    if (!mounted) return
    mounted = false
    const current = entries.get(key)
    if (!current) return
    replaceEntry(key, { ...current, mounts: Math.max(0, current.mounts - 1) })
    forgetIfIdle(key)
  }
}

/**
 * Speak a banner transition once for this move operation. The transition
 * includes state and words, so departing, uncertain, and departed each
 * speak once even when two panes observe them together.
 */
export function observeMoveBarBanner(key: string, transition: string, text: string): boolean {
  const entry = ensureEntry(key)
  if (!entry || entry.claimed.has(transition)) return false
  entry.claimed.add(transition)
  announce(text.replace(/…$/, '.'))
  notify()
  return true
}

/** Start a keep for this operation. False when one is already running. */
export function beginMoveBarKeep(key: string, keep: MoveBarKeep): boolean {
  const entry = ensureEntry(key)
  if (!entry || entry.keep) return false
  replaceEntry(key, { ...entry, keep })
  announce(keep.force
    ? `Keeping this thread here anyway. Asking ${keep.machineName} to give it back.`
    : `Asking ${keep.machineName} to give this thread back.`)
  notify()
  return true
}

/**
 * Speak a keep result that has no toast, once for this operation. The
 * shell announcer carries it, so switching away while the keep runs does
 * not lose it. Completed and failure keep their toasts instead.
 */
export function announceMoveBarKeepResult(key: string, outcome: 'released' | 'nothing' | 'stale', machineName: string): boolean {
  // The running keep's own entry, never a fresh claim: a newer operation
  // may have advanced the tombstone while this keep was settling, and its
  // result still has to speak exactly once.
  const entry = entries.get(key)
  if (!entry) return false
  const transition = `keep-result\0${outcome}`
  if (entry.claimed.has(transition)) return false
  entry.claimed.add(transition)
  announce(outcome === 'released'
    ? `Thread kept here. ${machineName} gave it back.`
    : outcome === 'nothing'
      ? 'That move is already finished.'
      : 'That move already changed, so nothing was abandoned.')
  notify()
  return true
}

export function endMoveBarKeep(key: string): void {
  const entry = entries.get(key)
  if (!entry?.keep) return
  replaceEntry(key, { ...entry, keep: null })
  forgetIfIdle(key)
  notify()
}
