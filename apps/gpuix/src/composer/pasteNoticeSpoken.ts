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
const listeners = new Set<() => void>()
const emit = () => { for (const listener of listeners) listener() }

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
