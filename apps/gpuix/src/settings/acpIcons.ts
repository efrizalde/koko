// Registry agents' logos for Settings › Agent providers. The daemon fetches each one once (`acp.registry.icons`: HTTPS,
// 64 KiB, SVG only, checked and kept in its cache) and answers with monochrome SVG text, painted here as a tinted glyph.
// Asked for in one batch per frame and kept for the session; a row shows its letter tile until its logo arrives, and keeps
// it when there is none (a local command, an older daemon, a registry entry without an icon).
import { useEffect, useState } from 'react'
import { getClient } from '../state.ts'

const icons = new Map<string, string | null>()
const listeners = new Set<() => void>()
let queued = new Set<string>()
let flushing = false

function flush() {
  flushing = false
  const ids = [...queued]
  queued = new Set()
  const client = getClient()
  if (!ids.length || !client) { for (const id of ids) icons.delete(id); return }
  void client.call('acp.registry.icons', { ids }).then(
    (result) => { for (const id of ids) icons.set(id, result.icons[id] ?? null) },
    () => { for (const id of ids) icons.set(id, null) },
  ).finally(() => { for (const listener of listeners) listener() })
}

function request(ids: readonly string[]) {
  for (const id of ids) {
    if (icons.has(id)) continue
    icons.set(id, null)
    queued.add(id)
  }
  if (queued.size && !flushing) { flushing = true; queueMicrotask(flush) }
}

/** The logos of these registry agents that have arrived, by id. */
export function useAcpIcons(ids: readonly (string | null | undefined)[]): Record<string, string> {
  const wanted = ids.filter((id): id is string => !!id)
  const key = wanted.join('\n')
  const read = () => Object.fromEntries(wanted.flatMap((id) => { const svg = icons.get(id); return svg ? [[id, svg]] : [] }))
  const [found, setFound] = useState<Record<string, string>>(read)
  useEffect(() => {
    const update = () => setFound(read())
    listeners.add(update)
    request(wanted)
    update()
    return () => { listeners.delete(update) }
  }, [key])
  return found
}
