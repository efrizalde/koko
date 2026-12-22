// What a composer keeps while it is away: a thread's or project's text and attachments, by draft key. A request card that
// replaces the composer (`transcript/Requests.tsx`) unmounts it; the new composer reads the draft back, so nothing typed
// before the card, or while it waited for the reader to pause (`requests/typingGuard.ts`), is lost. Citation chips
// (`quotes.ts`) ride along so a quote survives the same round trip, and so does the queued follow-up the draft is
// editing (`queuedEdit.ts`), so a restart restores that edit in place instead of as an ordinary draft.
import type { Quote } from './quotes.ts'
import type { QueuedEditRef } from './queuedEdit.ts'

export interface StoredDraft<A> { text: string; attachments: A[]; quotes?: Quote[]; queuedEdit?: QueuedEditRef }

const LIMIT = 100

/** The sidebar marks for the stored draft keys (`nav/store.ts` `composerDrafts`): a thread draft marks its
 *  thread, a project or Coordinator draft marks its project, and the free draft marks New chat. Stored keys
 *  carry a pane prefix (`ComposerView`); other composers (tasks, questions) have no sidebar mark. Derived
 *  from the store itself, so a draft restored after a reload is listed again with no separate mark to lose. */
export function sidebarDraftKeys(keys: Iterable<string>): Record<string, true> {
  const marks: Record<string, true> = {}
  for (const key of keys) {
    const parts = key.split(':')
    const kind = parts.findIndex((part) => part === 'thread' || part === 'project' || part === 'coordinator')
    const id = kind >= 0 ? parts[kind + 1] : undefined
    if (!id) continue
    if (parts[kind] === 'thread') marks[`thread:${id}`] = true
    else if (id === 'free') marks['free:main'] = true
    else marks[`project:${id}:main`] = true
  }
  return marks
}

export function createDraftStore<A>(
  load: () => [string, StoredDraft<A>][],
  save: (entries: [string, StoredDraft<A>][]) => void,
  debounceMs = 0,
  onChange?: (keys: string[]) => void,
) {
  const drafts = new Map<string, StoredDraft<A>>(load())
  // A new draft whose send is still on its way (`retain`): out of the composer, so no
  // remount reloads the sent prompt, but still persisted and listed until the turn is
  // dispatched. A reload in that window restores it as an ordinary draft.
  const retained = new Map<string, { draft: StoredDraft<A>; token: number }>()
  // Bumped only when a key's stored content actually changes, so an async send can
  // tell its own draft from one typed after it left (`token`/`drop` below).
  const versions = new Map<string, number>()
  const same = (a: StoredDraft<A> | undefined, text: string, attachments: A[], quotes: Quote[], queuedEdit?: QueuedEditRef) =>
    !!a && a.text === text && a.attachments.length === attachments.length &&
    a.queuedEdit?.id === queuedEdit?.id && a.queuedEdit?.fingerprint === queuedEdit?.fingerprint &&
    a.attachments.every((item, i) => item === attachments[i] ||
      (typeof item === 'object' && item !== null && 'id' in item && typeof attachments[i] === 'object' && attachments[i] !== null && 'id' in attachments[i]
        ? (item as { id: unknown }).id === (attachments[i] as { id: unknown }).id
        : JSON.stringify(item) === JSON.stringify(attachments[i]))) &&
    (a.quotes?.length ?? 0) === quotes.length && (a.quotes ?? []).every((q, i) => q.id === quotes[i]?.id)
  const bump = (key: string) => versions.set(key, (versions.get(key) ?? 0) + 1)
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
    // Retained drafts ride along in every write, so a later keep or a pending
    // debounce can never erase the persisted copy mid-send.
    const held = [...retained].filter(([key]) => !drafts.has(key)).map(([key, value]) => [key, value.draft] as [string, StoredDraft<A>])
    save([...drafts, ...held].slice(-LIMIT))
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
  const keys = () => [...drafts.keys(), ...[...retained.keys()].filter((key) => !drafts.has(key))]
  const changed = () => onChange?.(keys())
  return {
    get: (key: string) => drafts.get(key),
    /** Every stored draft key, retained ones included, for listing what a reload restored. */
    keys,
    /** Keeps the draft, or forgets the key when every part is empty, and schedules/writes the result out.
     *  New content replaces a retained draft; clearing an empty composer leaves it, since the
     *  composer cleared because its prompt is on its way, not because the draft was abandoned. */
    keep(key: string, text: string, attachments: A[], quotes: Quote[] = [], queuedEdit?: QueuedEditRef) {
      const existed = drafts.has(key)
      if (text || attachments.length || quotes.length) {
        const current = drafts.get(key)
        // A remount re-keeps the exact objects it read back. Writing the store out again would
        // only re-stringify every draft, data URIs included, so an identical keep saves nothing.
        // Identity, not `same`: an attachment updated under the same id (its asset, path or stale
        // flag) arrives as a new object and must still be saved.
        if (current && !retained.has(key) && same(current, text, attachments, quotes, queuedEdit) &&
          current.attachments.every((item, i) => item === attachments[i]) &&
          (current.quotes ?? []).every((quote, i) => quote === quotes[i])) return
        if (!same(current, text, attachments, quotes, queuedEdit)) bump(key)
        drafts.set(key, { text, attachments, ...(quotes.length ? { quotes } : {}), ...(queuedEdit ? { queuedEdit } : {}) })
        retained.delete(key)
      } else if (!existed) {
        // An empty composer with nothing stored (a mount, a thread switch) changes nothing; a
        // retained draft under the key stays, and its own write already covered it.
        return
      } else if (drafts.delete(key)) {
        bump(key)

      }
      schedule()
      // The sidebar marks only which keys exist, so typing into an existing draft does not re-announce them.
      if (existed !== drafts.has(key)) changed()
    },
    /** Marks a draft as on its way: the composer lets go of it, but it stays persisted and
     *  listed until `drop` with a flush confirms the turn was dispatched. The token stays
     *  valid, so that later drop can still tell this draft from a newer one. */
    retain(key: string, token?: number) {
      const draft = drafts.get(key)
      if (!draft) return false
      if (token !== undefined && token !== (versions.get(key) ?? 0)) return false
      drafts.delete(key)
      retained.set(key, { draft, token: token ?? versions.get(key) ?? 0 })
      schedule()
      changed()
      return true
    },
    /** The draft instance now stored under `key`: capture before an async send, pass to `drop`. */
    token(key: string) { return versions.get(key) ?? 0 },
    /** Forgets a draft that left (sent); `persist` writes it out when requested. With a `token`
     *  from before the send, a draft typed meanwhile (same key, new instance) is left alone:
     *  a late success must not clear the current draft. Returns whether it dropped. */
    drop(key: string, flushNow = false, token?: number) {
      const held = retained.get(key)
      if (token !== undefined && token !== (versions.get(key) ?? 0) && held?.token !== token) return false
      let deleted = false
      if (token === undefined || token === (versions.get(key) ?? 0)) {
        deleted = drafts.delete(key)
        if (deleted) bump(key)
      }
      // A retained draft leaves only on a flushing drop (dispatched) or a tokenless
      // forget; a plain drop clears the composer copy and keeps it listed.
      const heldRemoved = !!held && (token === undefined || (flushNow && held.token === token)) && retained.delete(key)
      if (flushNow) {
        dirty = true
        persistNow()
      }
      if (deleted || heldRemoved) changed()
      return true
    },
    /**
     * The thread finished moving to another machine (`continueOn.ts` `draftCarryTarget`): every draft
     * held under its id, in whichever pane, moves to the thread it continues as, so opening that
     * thread finds the half-written message. A draft the continued thread already has is merged,
     * never replaced: its text stays first, the carried text follows, attachments and quotes union.
     * The queued follow-up a carried draft was editing stays behind (its queue row is on the old
     * machine), so the text arrives as an ordinary draft. Quotes pinned to the old thread are
     * re-pinned to the continued one. Returns whether anything moved; a replay finds no draft under
     * the old id and moves nothing, so reconnects cannot duplicate it.
     */
    carryThread(fromId: string, toId: string, peerMachineId?: string, remapAttachment?: (attachment: A) => A): boolean {
      if (fromId === toId) return false
      let carried = false
      for (const key of [...drafts.keys()]) {
        const suffix = `:thread:${fromId}`
        if (key !== `thread:${fromId}` && !key.endsWith(suffix)) continue
        const source = drafts.get(key)!
        const targetKey = `${key.slice(0, key.length - fromId.length)}${toId}`
        const target = drafts.get(targetKey)
        const attachments = [...(target?.attachments ?? [])]
        for (const attachment of source.attachments) {
          const moved = remapAttachment ? remapAttachment(attachment) : attachment
          const id = typeof moved === 'object' && moved !== null && 'id' in moved ? (moved as { id: unknown }).id : undefined
          if (id !== undefined && attachments.some((held) => typeof held === 'object' && held !== null && 'id' in held && (held as { id: unknown }).id === id)) continue
          attachments.push(moved)
        }
        const quotes = [...(target?.quotes ?? [])]
        for (const quote of source.quotes ?? []) {
          if (quotes.some((held) => held.id === quote.id)) continue
          quotes.push({
            ...quote,
            ...(quote.destination?.threadId === fromId ? { destination: { threadId: toId, machineId: peerMachineId } } : {}),
            ...(quote.side?.hostId === fromId ? { side: { hostId: toId, machineId: peerMachineId } } : {}),
          })
        }
        const text = !target?.text ? source.text
          : !source.text || target.text.includes(source.text) ? target.text
          : `${target.text}\n\n${source.text}`
        drafts.delete(key)
        bump(key)
        drafts.set(targetKey, {
          text,
          attachments,
          ...(quotes.length ? { quotes } : {}),
          ...(target?.queuedEdit ? { queuedEdit: target.queuedEdit } : {}),
        })
        bump(targetKey)
        carried = true
      }
      if (carried) {
        schedule()
        changed()
      }
      return carried
    },
    /** Replaces everything with what storage holds (another environment became active). */
    reload() {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      dirty = false
      drafts.clear()
      retained.clear()
      versions.clear()
      for (const [key, value] of load()) drafts.set(key, value)
      changed()
    },
    persist: persistNow,
  }
}
