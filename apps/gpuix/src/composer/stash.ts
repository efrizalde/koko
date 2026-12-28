// The prompt stash: drafts set aside on purpose, with their attachments,
// mention chips and quote chips, to restore later — from any composer. Bounded at a hundred entries,
// and never silently pruned: a full stash refuses the next draft until the
// person restores or deletes one. Entries remember the machine their
// attachments were uploaded to, so a restore elsewhere uploads them again
// there instead of sending another machine's uploads (`Composer.tsx`).
import { useSyncExternalStore } from 'react'
import { load as loadPreference, save as savePreference } from '../shell/persist.ts'
import type { StoredReferences } from './promptDraft.ts'
import { quotePreview, type Quote } from './quotes.ts'
import { clipGraphemesWithin } from '../../../../packages/koko-client/src/text.ts'

/** An attachment as the composer holds it (the drafts store persists the same shape). */
export interface StashedAttachment {
  id: string
  name: string
  media_type: string
  size: number
  label: string
  path: string
  hash?: string
  machine?: string
  asset?: string
  /** Restored from a sent prompt: draft cleanup never deletes this upload. */
  borrowed?: boolean
}

export interface StashEntry {
  id: string
  /** When it was stashed (ISO), for the list. */
  at: string
  text: string
  attachments: StashedAttachment[]
  references: StoredReferences
  /**
   * Citation chips held above the composer, comments included, in draft
   * order. Absent on entries stashed before chips rode the stash.
   */
  quotes?: Quote[]
  /** The thread the draft was written in, when there was one. */
  threadId?: string
  /** The machine its attachments upload to (`''` is the machine the user is at). */
  machine: string
}

export const STASH_LIMIT = 100

export function createStashStore(load: () => StashEntry[], save: (entries: StashEntry[]) => void) {
  let entries = load()
  let newestFirst: StashEntry[] | null = null
  const listeners = new Set<() => void>()
  const publish = () => {
    newestFirst = null
    save(entries)
    for (const listener of [...listeners]) listener()
  }
  return {
    /** Newest first, for the list; the same array until the stash changes. */
    list: () => (newestFirst ??= [...entries].reverse()),
    get: (id: string) => entries.find((e) => e.id === id),
    /** False when the stash is full: nothing is dropped to make room. */
    add(entry: StashEntry): boolean {
      if (entries.length >= STASH_LIMIT) return false
      entries = [...entries, entry]
      publish()
      return true
    },
    remove(id: string) {
      if (!entries.some((e) => e.id === id)) return
      entries = entries.filter((e) => e.id !== id)
      publish()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

export const stashes = createStashStore(
  () => loadPreference<StashEntry[]>('koko.composer.stashes', []),
  (entries) => savePreference('koko.composer.stashes', entries),
)

/** The stash list, newest first; re-renders when any composer stashes or restores. */
export function useStashes(): StashEntry[] {
  return useSyncExternalStore(stashes.subscribe, () => stashes.list())
}

/** One line for the stash list: the prompt's first words, its files, or its quote. */
export function stashPreview(entry: StashEntry): string {
  const text = entry.text.replace(/\s+/g, ' ').trim()
  if (text) return clipGraphemesWithin(text, 80)
  const names = entry.attachments.map((a) => a.name)
  if (names.length) return names.join(', ')
  const quote = entry.quotes?.[0]
  return quote ? quotePreview(quote.text, 80) : 'Empty prompt'
}
