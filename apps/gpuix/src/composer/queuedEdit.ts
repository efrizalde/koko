// The remembered queued-follow-up edit (#1153): which queued row a saved
// draft is editing, kept with the draft so a restart restores the edit in
// place instead of turning it into an ordinary draft that would send twice.
//
// The reference carries a fingerprint of the row's message parts as they
// stood when editing began, not just the row id. A stale record therefore
// cannot attach to a different follow-up that reuses the id, and a row that
// was edited elsewhere while this composer was away reads as changed rather
// than being silently overwritten on save.
import type { ContentPart, QueuedMessage } from '../../../../packages/koko-client/src/types.ts'

export interface QueuedEditRef {
  id: string
  /** Fingerprint of the queued row's parts when the edit began. */
  fingerprint: string
}

/** A stable fingerprint of a queued row's parts (cyrb53 over their JSON). */
export function fingerprintQueuedParts(parts: readonly ContentPart[]): string {
  const text = JSON.stringify(parts)
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return `${(h2 >>> 0).toString(16)}-${(h1 >>> 0).toString(16)}-${text.length}`
}

export const queuedEditRef = (item: QueuedMessage): QueuedEditRef => ({
  id: item.id,
  fingerprint: fingerprintQueuedParts(item.message.parts),
})

export type QueuedEditState =
  /** The queue has not loaded yet; the remembered edit waits for it. */
  | 'waiting'
  /** The row is still queued exactly as it was when editing began. */
  | 'attached'
  /** The row left the queue (sent, removed, or merged) while away. */
  | 'gone'
  /** The row is queued but its parts changed (edited elsewhere, or an id reused). */
  | 'changed'

export function queuedEditState(ref: QueuedEditRef, rows: readonly QueuedMessage[] | undefined): QueuedEditState {
  if (!rows) return 'waiting'
  const row = rows.find((item) => item.id === ref.id)
  if (!row) return 'gone'
  return fingerprintQueuedParts(row.message.parts) === ref.fingerprint ? 'attached' : 'changed'
}
