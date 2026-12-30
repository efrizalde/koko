// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Saved memories (#248 §2): one scope's entries (`memory.list`), the scopes Settings offers (`memory.scopes`), search, and the
// reads and writes the entry editor makes. Lists re-read on `memory.changed` for their scope (the feed in `store.ts` follows it).
import { useEffect, useState } from 'react'
import type {
  MemoryEntry,
  MemoryEntrySummary,
  MemoryScope,
  MemoryScopeInfo,
  MemorySearchHit,
} from '../../../../packages/koko-client/src/types.ts'
import { memoryScopeKey, sameMemoryScope } from '../../../../packages/koko-client/src/pals.ts'
import { getClient, useApp } from '../state.ts'
import { isMethodNotFound, onMemoryChanged } from './store.ts'

function requireClient() {
  const client = getClient()
  if (!client) throw new Error('Reconnect and try again.')
  return client
}

export interface MemoryListState {
  entries: MemoryEntrySummary[]
  loaded: boolean
  /** The daemon has no saved memories (an older Koko). */
  unsupported: boolean
  error: unknown
}

const EMPTY: MemoryListState = { entries: [], loaded: false, unsupported: false, error: null }

/** One scope's entries, kept current. `null` reads nothing. */
export function useMemoryEntries(scope: MemoryScope | null): MemoryListState & { reload: () => void } {
  const status = useApp((s) => s.status)
  const key = scope ? memoryScopeKey(scope) : ''
  const [state, setState] = useState<{ key: string; value: MemoryListState }>({ key, value: EMPTY })
  const [nonce, setNonce] = useState(0)
  useEffect(() => {
    if (!scope || status !== 'open') return
    let alive = true
    const read = () => {
      const client = getClient()
      if (!client) return
      client.call('memory.list', { scope }).then(
        (result) => { if (alive) setState({ key, value: { entries: Array.isArray(result.entries) ? result.entries : [], loaded: true, unsupported: false, error: null } }) },
        (error) => { if (alive) setState((current) => ({ key, value: { ...(current.key === key ? current.value : EMPTY), loaded: true, unsupported: isMethodNotFound(error), error } })) },
      )
    }
    read()
    const off = onMemoryChanged((event) => { if (!event || sameMemoryScope(event.scope, scope)) read() })
    return () => { alive = false; off() }
  }, [key, status, nonce])
  return { ...(state.key === key ? state.value : EMPTY), reload: () => setNonce((n) => n + 1) }
}

const scopeOrder: Record<MemoryScope['kind'], number> = { user: 0, pal: 1, project: 2 }

/** The scopes Settings › Memory offers: About you first, then each Pal's, then each project's. */
export function useMemoryScopes(): { scopes: MemoryScopeInfo[]; loaded: boolean; unsupported: boolean } {
  const status = useApp((s) => s.status)
  const [state, setState] = useState<{ scopes: MemoryScopeInfo[]; loaded: boolean; unsupported: boolean }>({ scopes: [], loaded: false, unsupported: false })
  useEffect(() => {
    if (status !== 'open') return
    let alive = true
    const read = () => {
      const client = getClient()
      if (!client) return
      client.call('memory.scopes', {}).then(
        (result) => {
          if (!alive) return
          const scopes = Array.isArray(result.scopes) ? [...result.scopes] : []
          scopes.sort((a, b) => scopeOrder[a.scope.kind] - scopeOrder[b.scope.kind] || a.label.localeCompare(b.label))
          setState({ scopes, loaded: true, unsupported: false })
        },
        (error) => { if (alive) setState((current) => ({ ...current, loaded: true, unsupported: isMethodNotFound(error) })) },
      )
    }
    read()
    const off = onMemoryChanged(() => read())
    return () => { alive = false; off() }
  }, [status])
  return state
}

/** Search one scope (or every scope with `null`). */
export async function searchMemory(scope: MemoryScope | null, query: string): Promise<MemorySearchHit[]> {
  const result = await requireClient().call('memory.search', { scope, query, limit: 50 })
  return Array.isArray(result.hits) ? result.hits : []
}

export const readMemory = (scope: MemoryScope, name: string): Promise<MemoryEntry> => requireClient().call('memory.read', { scope, name })

/** Save an entry; `expectedUpdatedAt` is when the editor opened it, and a later change by a session is a conflict unless `force`. */
export const updateMemory = (scope: MemoryScope, name: string, title: string, body: string, expectedUpdatedAt: string | null, force = false): Promise<MemoryEntry> =>
  requireClient().call('memory.update', { scope, name, title, body, expected_updated_at: expectedUpdatedAt, ...(force ? { force: true } : {}) })

/** Delete everything one scope holds. */
export const clearMemory = async (scope: MemoryScope): Promise<void> => {
  await requireClient().call('memory.clear', { scope, confirm: true })
}

/** Delete an entry as the editor saw it; a change since then is a conflict unless `force`. */
export const deleteMemory = async (scope: MemoryScope, name: string, expectedUpdatedAt: string | null, force = false): Promise<void> => {
  await requireClient().call('memory.delete', { scope, name, expected_updated_at: expectedUpdatedAt, ...(force ? { force: true } : {}) })
}
