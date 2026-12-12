// What a composer keeps while it is away: a thread's or project's text and attachments, by draft key. A request card that
// replaces the composer (`transcript/Requests.tsx`) unmounts it; the new composer reads the draft back, so nothing typed
// before the card, or while it waited for the reader to pause (`requests/typingGuard.ts`), is lost. Citation chips
// (`quotes.ts`) ride along so a quote survives the same round trip.
import type { Quote } from './quotes.ts'

export interface StoredDraft<A> { text: string; attachments: A[]; quotes?: Quote[] }

const LIMIT = 100

export function createDraftStore<A>(
  load: () => [string, StoredDraft<A>][],
  save: (entries: [string, StoredDraft<A>][]) => void,
  debounceMs = 0,
) {
  const drafts = new Map<string, StoredDraft<A>>(load())
  let timer: ReturnType<typeof setTimeout> | undefined
  let dirty = false
  let exitHooked = false
  const persistNow = () => {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!dirty) return
    dirty = false
    save([...drafts].slice(-LIMIT))
  }
  const schedule = () => {
    dirty = true
    if (debounceMs <= 0) {
      persistNow()
      return
    }
    if (!exitHooked && typeof process !== 'undefined' && typeof process.on === 'function') {
      exitHooked = true
      process.on('exit', persistNow)
    }
    if (timer) clearTimeout(timer)
    timer = setTimeout(persistNow, debounceMs)
  }
  return {
    get: (key: string) => drafts.get(key),
    /** Keeps the draft, or forgets the key when every part is empty, and schedules/writes the result out. */
    keep(key: string, text: string, attachments: A[], quotes: Quote[] = []) {
      if (text || attachments.length || quotes.length) drafts.set(key, { text, attachments, ...(quotes.length ? { quotes } : {}) })
      else drafts.delete(key)
      schedule()
    },
    /** Forgets a draft that left (sent); `persist` writes it out when requested. */
    drop(key: string, flushNow = false) {
      drafts.delete(key)
      if (flushNow) {
        dirty = true
        persistNow()
      }
    },
    /** Replaces everything with what storage holds (another environment became active). */
    reload() {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      dirty = false
      drafts.clear()
      for (const [key, value] of load()) drafts.set(key, value)
    },
    persist: persistNow,
  }
}
