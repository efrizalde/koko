// Hiding a pending request card while reading: the card folds to a slim bar
// above the composer and the transcript gets the room back. Collapsing never
// answers, cancels, or times out the request — the card stays mounted (so a
// half-typed answer survives), its question deadline pauses like it does for
// a held card (`typingGuard.ts`), and the composer comes back while it is
// hidden. Expanding restores the card in place.
//
// The state is module-level, keyed by request id, so the stack that draws
// the bar, the page that keeps or hides the composer (`useBlockingRequest`)
// and the deadline pause all agree. A new request has a new id, so it always
// surfaces expanded; a collapsed id is forgotten when its request resolves.
import { useSyncExternalStore } from 'react'

export interface CollapseStore {
  isCollapsed: (id: string) => boolean
  collapse: (id: string) => void
  expand: (id: string) => void
  /** The request is gone (answered, or its thread closed). */
  forget: (id: string) => void
  subscribe: (listener: () => void) => () => void
}

export function createCollapseStore(): CollapseStore {
  const collapsed = new Set<string>()
  const listeners = new Set<() => void>()
  const emit = () => { for (const listener of [...listeners]) listener() }
  return {
    isCollapsed: (id) => collapsed.has(id),
    collapse(id) { if (!collapsed.has(id)) { collapsed.add(id); emit() } },
    expand(id) { if (collapsed.delete(id)) emit() },
    forget(id) { if (collapsed.delete(id)) emit() },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}

const store = createCollapseStore()

export const collapseRequest = (id: string) => store.collapse(id)
export const expandRequest = (id: string) => store.expand(id)
export const forgetCollapsedRequest = (id: string) => store.forget(id)

/** Whether this request is currently folded to its bar. */
export function useCollapsedRequest(id: string | null | undefined): boolean {
  return useSyncExternalStore(store.subscribe, () => !!id && store.isCollapsed(id))
}

/** The bar's line: what is waiting, and that it is only hidden. */
export function collapsedBarLabel(title: string, count: number): string {
  return count > 1 ? `${title} · ${count} waiting, hidden while you read` : `${title} · hidden while you read`
}
