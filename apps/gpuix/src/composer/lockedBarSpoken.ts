// What a screen reader hears from the bars that take the composer's place
// on a thread that cannot be continued (`ReadOnlyBar.tsx`,
// `InboundBar.tsx`). Both bars are plain text, so opening the thread
// replaced the composer with silence. The bar's own words speak once per
// thread through a polite live region that mounts empty and fills after a
// beat, since a region mounting with its text can be missed.
//
// Claims live in this shared store, keyed by bar, thread, and machine, not
// in the bar. The same thread can show in two panes, and local state would
// speak in both or again on return. One mounted bar claims the line, the
// others stay quiet, and a delivered line never repeats when the thread is
// reopened. A claimant leaving before delivery hands the line to a
// remaining bar. Updated words, such as the calling machine's name
// resolving, speak again through one claimant.
export const READ_ONLY_BAR_LINE = 'This thread is read-only. It can no longer be continued.'

export type LockedBarKind = 'read-only' | 'inbound'

export function lockedBarKey(kind: LockedBarKind, threadId: string, machineId?: string): string {
  return JSON.stringify([kind, machineId ?? '', threadId])
}

interface LockedBarEntry {
  line: string
  owner: string | null
  delivered: boolean
}

let entries: ReadonlyMap<string, LockedBarEntry> = new Map()
const listeners = new Set<() => void>()
const notify = () => { for (const listener of listeners) listener() }

export const lockedBarEntries = (): ReadonlyMap<string, LockedBarEntry> => entries
export function subscribeLockedBar(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function setEntry(key: string, entry: LockedBarEntry): void {
  entries = new Map(entries).set(key, entry)
  notify()
}

export type LockedBarClaim = 'pending' | 'delivered' | 'other'

export interface LockedBarLabel { key: string; line: string }

/** The label a mounted bar may still show. Switching the bar to another
 * thread consumes the delivered label, so switching back cannot speak it
 * again through the stale local state. */
export function lockedBarLabelFor(label: LockedBarLabel | null, key: string): LockedBarLabel | null {
  return label?.key === key ? label : null
}

/** Claim the line for one mounted bar. Idempotent for the current owner. */
export function claimLockedBar(key: string, line: string, instance: string): LockedBarClaim {
  const entry = entries.get(key)
  if (!entry) {
    setEntry(key, { line, owner: instance, delivered: false })
    return 'pending'
  }
  if (entry.line !== line) {
    // Updated words speak again. While delivery is still pending the
    // current owner keeps the line, so a second pane cannot steal it.
    const owner = entry.delivered || !entry.owner ? instance : entry.owner
    setEntry(key, { line, owner, delivered: false })
    return owner === instance ? 'pending' : 'other'
  }
  if (entry.owner === instance) return entry.delivered ? 'delivered' : 'pending'
  if (!entry.owner && !entry.delivered) {
    setEntry(key, { ...entry, owner: instance })
    return 'pending'
  }
  return 'other'
}

/** Mark the line delivered. Only the owner, with the current words, can. */
export function deliverLockedBar(key: string, line: string, instance: string): boolean {
  const entry = entries.get(key)
  if (!entry || entry.owner !== instance || entry.line !== line || entry.delivered) return false
  setEntry(key, { ...entry, delivered: true })
  return true
}

/** A bar leaving before delivery hands the line to a remaining bar. */
export function releaseLockedBar(key: string, instance: string): void {
  const entry = entries.get(key)
  if (!entry || entry.owner !== instance || entry.delivered) return
  setEntry(key, { ...entry, owner: null })
}
