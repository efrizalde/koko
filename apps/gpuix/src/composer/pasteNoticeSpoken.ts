// Spoken large-paste results (#37): the notice row is visible, but it mounts
// beside the editor while focus stays there, so a screen reader hears nothing
// when a paste becomes a file or when its undo lands. Lines queue outside the
// composer, keyed by the composer's identity, so a line offered just before
// switching away is still spoken on return, in that composer only, and a
// repeat of the same line speaks again through its own queue entry. The
// pasted text itself never enters a line, only the token and its size.
import { formatBytes } from '../../../../packages/koko-client/src/textPreview.ts'

export type PasteNoticeEvent =
  | { kind: 'attached'; token: string; bytes: number }
  | { kind: 'inline' | 'kept' | 'removed'; token: string }
  | { kind: 'restored' }

/** One composer's spoken queue. Drafts are pane plus draft key, so two panes
 * holding drafts for the same project, or two free drafts, stay independent and
 * a draft machine switch keeps its queue. Threads are machine plus thread, so
 * the same thread in two panes shares one claim while identical thread ids on
 * different machines stay independent. */
export function pasteSpokenIdentity(input: { paneId: string; draftKey: string; threadId?: string; machineId?: string }): string {
  return input.threadId
    ? JSON.stringify(['thread', input.machineId ?? 'local', input.threadId])
    : JSON.stringify(['draft', input.paneId, input.draftKey])
}

function threadIdentity(identity: string): { machineId: string; threadId: string } | null {
  try {
    const parsed: unknown = JSON.parse(identity)
    return Array.isArray(parsed) && parsed[0] === 'thread' && typeof parsed[1] === 'string' && typeof parsed[2] === 'string'
      ? { machineId: parsed[1], threadId: parsed[2] }
      : null
  } catch {
    return null
  }
}

/** Keep file pressed: while the upload still runs the kept result is held, so a
 * failure can restore the text inline without a kept line to take back. */
export function pasteKeepSpoken(pending: boolean, token: string): PasteNoticeEvent | null {
  return pending ? null : { kind: 'kept', token }
}

/** The upload settled: the first moment attached or kept is true. A cancelled
 * paste (inline or removed mid-upload) already spoke its own result. */
export function pasteUploadSettledSpoken(input: { ok: boolean; cancelled: boolean; kept: boolean; token: string; bytes: number }): PasteNoticeEvent | null {
  if (input.cancelled) return null
  if (!input.ok) return { kind: 'restored' }
  return input.kept ? { kind: 'kept', token: input.token } : { kind: 'attached', token: input.token, bytes: input.bytes }
}

export function pasteNoticeSpoken(event: PasteNoticeEvent): string {
  switch (event.kind) {
    case 'attached':
      return `Large paste attached as ${event.token}, ${formatBytes(event.bytes)}. Paste inline, keep the file, or remove it.`
    case 'inline':
      return `Pasted text is back inline. ${event.token} removed.`
    case 'kept':
      return `Kept ${event.token} as a file.`
    case 'removed':
      return `Removed ${event.token}.`
    case 'restored':
      return 'Pasted text is back inline.'
  }
}

export interface PasteSpokenEntry {
  id: number
  identity: string
  line: string
  /** The announcer instance delivering this line, so two panes never speak it twice. */
  claimedBy: string | null
  /** The line reached the live region; an owner leaving after this never repeats it. */
  delivered: boolean
}

let nextId = 0
let queue: PasteSpokenEntry[] = []
const mounted = new Map<string, Set<string>>()
const listeners = new Set<() => void>()
const emit = () => { for (const listener of listeners) listener() }

/** Move queued lines to the identity a thread continues under. Delivered lines
 * are finished and never repeat under the new identity. */
export function rekeyPasteSpoken(from: string, to: string): void {
  if (from === to || !queue.some((entry) => entry.identity === from)) return
  queue = queue.flatMap((entry) => entry.identity !== from
    ? [entry]
    : entry.delivered ? [] : [{ ...entry, identity: to, claimedBy: null }])
  emit()
}

/** A thread remounting under a new machine after a move takes its queued lines
 * with it, but only when no announcer is left under the old machine and the new
 * identity has no queue of its own. Identical ids mounted on both machines at
 * once are separate threads and never steal each other's lines. */
function migratePasteSpoken(identity: string): void {
  const target = threadIdentity(identity)
  if (!target || queue.some((entry) => entry.identity === identity)) return
  const candidates = queue.filter((entry) => {
    const source = threadIdentity(entry.identity)
    return source?.threadId === target.threadId && source.machineId !== target.machineId && !mounted.get(entry.identity)?.size
  })
  const newest = candidates.at(-1)
  if (newest) rekeyPasteSpoken(newest.identity, identity)
}

/** Register a mounted announcer. Mounting a thread under a new machine first
 * migrates its queue, before the announcer can claim a line. */
export function mountPasteSpoken(owner: string, identity: string): () => void {
  migratePasteSpoken(identity)
  const owners = mounted.get(identity) ?? new Set<string>()
  owners.add(owner)
  mounted.set(identity, owners)
  return () => {
    owners.delete(owner)
    if (!owners.size) mounted.delete(identity)
  }
}

export function subscribePasteSpoken(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** The oldest line waiting for this composer, claimed or not. */
export function pasteSpokenHead(identity: string): PasteSpokenEntry | null {
  return queue.find((entry) => entry.identity === identity) ?? null
}

export function offerPasteSpoken(identity: string, event: PasteNoticeEvent): void {
  queue = [...queue, { id: ++nextId, identity, line: pasteNoticeSpoken(event), claimedBy: null, delivered: false }]
  emit()
}

/** Claim the head line for one announcer. False when another announcer holds it. */
export function claimPasteSpoken(id: number, owner: string): boolean {
  const entry = queue.find((candidate) => candidate.id === id)
  if (!entry || (entry.claimedBy && entry.claimedBy !== owner)) return false
  if (entry.claimedBy !== owner) {
    queue = queue.map((candidate) => (candidate.id === id ? { ...candidate, claimedBy: owner } : candidate))
    emit()
  }
  return true
}

export function deliverPasteSpoken(id: number, owner: string): void {
  const entry = queue.find((candidate) => candidate.id === id)
  if (!entry || entry.claimedBy !== owner || entry.delivered) return
  queue = queue.map((candidate) => (candidate.id === id ? { ...candidate, delivered: true } : candidate))
  emit()
}

/** The owner left before delivery: the line waits for the remaining or returning composer. */
export function releasePasteSpoken(id: number, owner: string): void {
  const entry = queue.find((candidate) => candidate.id === id)
  if (!entry || entry.claimedBy !== owner) return
  if (entry.delivered) {
    queue = queue.filter((candidate) => candidate.id !== id)
  } else {
    queue = queue.map((candidate) => (candidate.id === id ? { ...candidate, claimedBy: null } : candidate))
  }
  emit()
}

export function finishPasteSpoken(id: number, owner: string): void {
  const entry = queue.find((candidate) => candidate.id === id)
  if (!entry || entry.claimedBy !== owner) return
  queue = queue.filter((candidate) => candidate.id !== id)
  emit()
}
