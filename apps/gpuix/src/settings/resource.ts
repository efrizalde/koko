import { useEffect, useRef, useState } from 'react'
import type { ConnectionStatus } from '../../../../packages/koko-client/src/client.ts'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import type { Methods } from '../../../../packages/koko-client/src/types.ts'
import { getClient, useApp } from '../state.ts'

/** True while a connection is active or trying to connect, false once failed or closed. */
export function isConnectionPending(status: ConnectionStatus): boolean {
  return status !== 'failed' && status !== 'closed'
}

/**
 * Reads only while this section is mounted, and re-reads on reconnection. No idle polling. A re-read of the same query
 * (`refresh`, a reconnection) keeps what is on screen until the answer arrives, so rows don't blank and the page doesn't
 * move under the pointer; a different query starts empty.
 */
export function useResource<M extends keyof Methods>(method: M, params: Methods[M][0], enabled = true) {
  const connection = useApp((s) => s.status)
  const [state, setState] = useState<{ data: Methods[M][1] | null; error: Error | null; loading: boolean }>({ data: null, error: null, loading: enabled && isConnectionPending(connection) })
  const [generation, setGeneration] = useState(0)
  const key = JSON.stringify(params)
  const query = `${method}:${key}`
  const shown = useRef(query)
  useEffect(() => {
    const client = getClient()
    if (!enabled) {
      setState((current) => current.loading ? { ...current, loading: false } : current)
      return
    }
    if (!isConnectionPending(connection)) {
      setState((current) => current.loading ? { ...current, loading: false } : current)
      return
    }
    if (!client || connection !== 'open') return
    let live = true
    const same = shown.current === query
    shown.current = query
    setState((current) => same ? { ...current, loading: true } : { data: null, error: null, loading: true })
    void client.call(method, JSON.parse(key)).then((data) => { if (live) setState({ data, error: null, loading: false }) }, (error) => { if (live) setState((current) => ({ data: same ? current.data : null, error: asError(error), loading: false })) })
    return () => { live = false }
  }, [method, key, enabled, generation, connection])
  return { ...state, refresh: () => setGeneration((v) => v + 1) }
}
