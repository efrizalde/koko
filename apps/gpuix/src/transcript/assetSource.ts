// Images stored outside the event log (#298) arrive as `koko://asset/<hash>`. They are fetched from the machine that
// owns the thread (`threadClient`), with that machine's credentials, and shown as a data URL. Virtual rows remount, so a
// bounded cache keeps recent ones; a stored file never changes, so a cached one never goes stale.
//
// Tiles load the daemon's thumbnail (`/assets/<id>/thumb`) and fall back to the original when the machine has none to
// give (an older daemon, a format with no static thumbnail); opening the image loads the original (`loadFull`).
import { useEffect, useState } from 'react'
import { assetFetchPlan } from '../../../../packages/koko-client/src/responseImages.ts'
import { mediaMissKey, permanentMissKind, sharedNegativeCache } from '../../../../packages/koko-client/src/negativeCache.ts'
import { threadClientOrNull, usePaneAccess, useThreadLive } from '../state.ts'
import { useEnvironment } from '../shell/environment.ts'

const LIMIT_BYTES = 32 * 1024 * 1024
const LIMIT_ENTRIES = 48
const cache = new Map<string, { source: string; bytes: number }>()
let bytes = 0

function remember(key: string, source: string, size: number) {
  if (size > LIMIT_BYTES / 2) return
  const prior = cache.get(key)
  if (prior) { bytes -= prior.bytes; cache.delete(key) }
  while (cache.size && (cache.size >= LIMIT_ENTRIES || bytes + size > LIMIT_BYTES)) {
    const oldest = cache.keys().next().value!
    bytes -= cache.get(oldest)!.bytes
    cache.delete(oldest)
  }
  cache.set(key, { source, bytes: size })
  bytes += size
}

async function fetchImage(owner: NonNullable<ReturnType<typeof threadClientOrNull>>, path: string, signal: AbortSignal): Promise<string> {
  const response = await owner.fetch(path, { signal })
  // The status rides along so a permanent miss (404/403) can be told from a transient failure (#479).
  if (!response.ok) throw Object.assign(Error('Image unavailable'), { status: response.status })
  const media = response.headers.get('content-type')?.split(';')[0]
  if (!media?.startsWith('image/')) throw Error('Image unavailable')
  const data = await response.arrayBuffer()
  return `data:${media};base64,${Buffer.from(data).toString('base64')}`
}

/** `path` is the daemon path (`/assets/<id>`). `source` is the tile's image (thumbnail when the machine serves one);
 *  `loadFull` fetches the original for the viewer, resolving null when it cannot. */
export function useAssetSource(path: string): { source?: string; failed?: boolean; loadFull: () => Promise<string | null> } {
  const environment = useEnvironment()
  const pane = usePaneAccess()
  const { selectedId, selectedMachineId } = pane.get()
  // An away machine leaves the image loading; it is fetched once the machine is back.
  const live = useThreadLive(selectedId, selectedMachineId)
  const key = `${environment.revision}:${selectedMachineId ?? ''}:${path}`
  // A permanently missing asset is remembered for a short window (#479): remounts, focus and reconnects
  // serve the not-found result instead of re-fetching, until the window expires or the user opens it.
  const account = environment.id, missKey = mediaMissKey(selectedMachineId ?? 'local', path.replace(/^\/assets\//, ''))
  const [image, setImage] = useState<{ key: string; source?: string; failed?: boolean }>(() => ({ key, source: cache.get(key)?.source }))
  useEffect(() => {
    const cached = cache.get(key)
    if (cached) { setImage({ key, source: cached.source }); return }
    if (sharedNegativeCache.lookup(account, missKey)) { setImage({ key, failed: true }); return }
    const probe = sharedNegativeCache.begin(account)
    const owner = threadClientOrNull(selectedId, selectedMachineId), abort = new AbortController()
    setImage({ key })
    if (!owner) return
    void (async () => {
      let lastError: unknown = null
      for (const candidate of assetFetchPlan(path)) {
        try {
          const source = await fetchImage(owner, candidate, abort.signal)
          if (abort.signal.aborted) return
          sharedNegativeCache.forget(account, missKey)
          remember(key, source, source.length)
          setImage({ key, source })
          return
        } catch (error) { lastError = error; if (abort.signal.aborted) return }
      }
      // Only the original's answer is a permanent miss: a thumbnail 404 just means "no thumbnail".
      const miss = permanentMissKind(lastError)
      if (miss) sharedNegativeCache.record(probe, missKey, miss)
      throw lastError ?? Error('Image unavailable')
    })().catch(() => { if (!abort.signal.aborted) setImage({ key, failed: true }) })
    return () => abort.abort()
  }, [key, live])
  const loadFull = async (): Promise<string | null> => {
    const fullKey = `${key}:full`
    const cached = cache.get(fullKey)
    if (cached) return cached.source
    const owner = threadClientOrNull(selectedId, selectedMachineId)
    if (!owner) return null
    // Opening the image is an explicit user action: it bypasses the negative cache (#479).
    const probe = sharedNegativeCache.begin(account)
    try {
      const source = await fetchImage(owner, path, new AbortController().signal)
      sharedNegativeCache.forget(account, missKey)
      remember(fullKey, source, source.length)
      return source
    } catch (error) {
      const miss = permanentMissKind(error)
      if (miss) sharedNegativeCache.record(probe, missKey, miss)
      return null
    }
  }
  return image.key === key ? { ...image, loadFull } : { loadFull }
}
