// A Pal's thread wears the Pal's avatar wherever a thread would wear its harness logo (`PalAvatar ?? ProviderMark`).
import { useEffect, useMemo, type ReactNode } from 'react'
import { palForThread } from '../../../../packages/koko-client/src/pals.ts'
import { PalAvatar } from './PalAvatar.tsx'
import { setRemotePalThreadIds, usePals } from './store.ts'
import { remotePalThreadIds, useRemotePals, useRemotePalsFeed } from './transfer/remote.ts'

/** The avatar that stands for a thread when a Pal owns it, here or on another computer; undefined for any other thread. */
export function useThreadPalAvatar(): (threadId: string | null, size?: number) => ReactNode | undefined {
  const pals = usePals((s) => s.pals)
  const remote = useRemotePals((s) => s.byMachine)
  return useMemo(() => (threadId, size = 14) => {
    let pal = palForThread(pals, threadId)
    let machineId: string | undefined
    if (!pal) for (const [id, list] of remote) if ((pal = palForThread(list ?? [], threadId))) { machineId = id; break }
    return pal ? <PalAvatar pal={pal} {...(machineId ? { machineId } : {})} size={size} testId="thread-pal-avatar" /> : undefined
  }, [pals, remote])
}

/** Follows other computers' Pals for the whole app, so their threads read as Pals before the sidebar has ever shown. */
export function RemotePalsFeed() {
  useRemotePalsFeed()
  const byMachine = useRemotePals((s) => s.byMachine)
  useEffect(() => { setRemotePalThreadIds(remotePalThreadIds()) }, [byMachine])
  return null
}
