import { Working } from '../kit/Working.tsx'
import { useEffect, useState } from 'react'
import { threadClientOrNull, useApp, useThreadLive } from '../state.ts'
import { activeEnvironment, useEnvironment } from '../shell/environment.ts'
import { Label, useTheme } from '../ui.tsx'
import { ResponseImage } from '../transcript/images.tsx'
import { mediaMissKey, permanentMissKind, sharedNegativeCache } from '../../../../packages/koko-client/src/negativeCache.ts'

// Virtual rows may remount. Keep a bounded preview cache, scoped to the connection.
const CACHE_ENTRIES = 16, CACHE_BYTES = 16 * 1024 * 1024
const cache = new Map<string, { source: string; bytes: number }>()
let bytes = 0
/** Adds an entry under the cache's bounds, evicting the oldest first. Sources larger than the byte budget are not kept. */
function remember(key: string, source: string, size: number) {
  if (size > CACHE_BYTES) return
  const prior = cache.get(key)
  if (prior) { bytes -= prior.bytes; cache.delete(key) }
  while (cache.size && (cache.size >= CACHE_ENTRIES || bytes + size > CACHE_BYTES)) { const oldest = cache.keys().next().value!; bytes -= cache.get(oldest)!.bytes; cache.delete(oldest) }
  cache.set(key, { source, bytes: size }); bytes += size
}
/** A just-sent image the composer already holds (a file path or a data URI): the bubble shows it at once instead of
 *  loading it back from the daemon, so the new chat's image flight lands on the picture (`draft/Morph.tsx`). Counted by
 *  the length of its source (a data URI holds the image) and bounded like a fetched one, so primed images cannot pile up. */
export function primeAttachmentImage(assetId: string, source: string) {
  const key = `${activeEnvironment().revision}:${assetId}`
  if (!cache.has(key)) remember(key, source, source.length)
}
export function AttachmentImage({ assetId, name }: { assetId: string; name: string }) {
  const t = useTheme(), environment = useEnvironment(), threadId = useApp(s => s.selectedId), machineId = useApp(s => s.selectedMachineId)
  const key = `${environment.revision}:${assetId}`
  // Away machine: the image waits (no throw into the composer's boundary) and loads once the machine is back.
  const live = useThreadLive(threadId, machineId)
  const [image, setImage] = useState<{ key: string; source?: string; failed?: boolean }>(() => ({ key, source: cache.get(key)?.source }))
  useEffect(() => {
    const cached = cache.get(key)
    if (cached) { setImage({ key, source: cached.source }); return }
    // A permanently missing attachment is remembered for a short window (#479) instead of
    // re-fetched on every remount, focus or reconnect.
    const account = environment.id, missKey = mediaMissKey(machineId ?? 'local', assetId)
    if (sharedNegativeCache.lookup(account, missKey)) { setImage({ key, failed: true }); return }
    const probe = sharedNegativeCache.begin(account)
    const owner = threadClientOrNull(threadId, machineId), abort = new AbortController()
    setImage({ key })
    if (!owner) return
    void (async () => {
      const response = await owner.fetch(`/assets/${encodeURIComponent(assetId)}`, { signal: abort.signal })
      if (!response.ok) throw Object.assign(Error('Image unavailable'), { status: response.status })
      const media = response.headers.get('content-type')?.split(';')[0]
      if (!media?.startsWith('image/')) throw Error('Image unavailable')
      const data = await response.arrayBuffer()
      if (abort.signal.aborted || threadClientOrNull(threadId, machineId) !== owner) return
      const source = `data:${media};base64,${Buffer.from(data).toString('base64')}`
      sharedNegativeCache.forget(account, missKey)
      remember(key, source, data.byteLength)
      setImage({ key, source })
    })().catch((error) => {
      const miss = permanentMissKind(error)
      if (miss && !abort.signal.aborted) sharedNegativeCache.record(probe, missKey, miss)
      if (!abort.signal.aborted) setImage({ key, failed: true })
    })
    return () => abort.abort()
  }, [key, assetId, live, environment.id, machineId])
  return <div testId={`attachment-image-${assetId}`} style={{ width: 64, minHeight: 64 }}>
    {image.key === key && image.source ? <ResponseImage source={image.source} label={name} thumbnail /> : image.failed ? <Label color={t.textSecondary} size={12}>Image unavailable</Label> : <Working size={12} label="Loading image" />}
  </div>
}
