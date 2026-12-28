// The Coordinator's "Tidy notes" offer for its project (`notes.tidy_offer`), read when the thread opens and again whenever
// notes change (an edit, a new claim, a checked-off stale flag). The card in the composer stack follows it.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { TidyOffer } from '../../../../packages/koko-client/src/types.ts'
import { projectClient } from '../state.ts'
import { clearTidyNotesResult, tidyNotesKey } from './tidyNotesSpoken.ts'

export function useTidyOffer(projectId: string | null | undefined, machineId?: string): [TidyOffer | null, (offer: TidyOffer) => void] {
  const [offer, setOffer] = useState<{ identity: string; offer: TidyOffer } | null>(null)
  const request = useRef(0)
  const identity = projectId ? tidyNotesKey(machineId, projectId) : null
  const read = useCallback(async () => {
    let client
    try { client = projectClient(projectId, machineId) } catch { return }
    if (!projectId || !identity || !client) return
    const mine = ++request.current
    try {
      const result = await client.call('notes.tidy_offer', { project_id: projectId })
      if (mine === request.current) {
        if (!result.offer) clearTidyNotesResult(identity)
        setOffer({ identity, offer: result })
      }
    } catch { /* An older daemon has no offer: the card never shows. */ }
  }, [projectId, machineId, identity])
  useEffect(() => {
    if (!projectId) return
    void read()
    let off: (() => void) | undefined
    try { off = projectClient(projectId, machineId)?.onNotification('notes.changed', () => void read()) } catch { /* The machine is away: the card keeps what it has. */ }
    return () => { request.current++; off?.() }
  }, [projectId, machineId, read])
  return [offer && offer.identity === identity ? offer.offer : null, (next) => {
    if (identity && !next.offer) clearTidyNotesResult(identity)
    setOffer(identity ? { identity, offer: next } : null)
  }]
}
