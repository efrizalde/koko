// Portions adapted from Apache-2.0 licensed upstream work, Copyright 2026 XD Inc. See third_party/pals-upstream/. Modified for Koko.
//
// Koko Pals learning (#248): drafting a Pal from a description, and a Pal's learning switches (`pals.learning.*`), re-read on
// `pals.changed`. A daemon without these methods answers "method not found": the surfaces that need them stay away.
import { useEffect, useState } from 'react'
import {
  PALS_CHANGED_NOTIFICATION,
  type PalDraft,
  type PalId,
  type PalLearningState,
  type PalsLearningSetParams,
} from '../../../../../packages/koko-client/src/types.ts'
import { getClient, useApp } from '../../state.ts'
import { isMethodNotFound } from '../store.ts'

function requireClient() {
  const client = getClient()
  if (!client) throw new Error('Reconnect and try again.')
  return client
}

/** Ask the daemon for a draft Pal. Throws so the dialog can show what went wrong. */
export const draftPal = (description: string, name: string | null): Promise<PalDraft> =>
  requireClient().call('pals.drafts.create', { description, ...(name ? { name } : {}) })

export interface LearningView {
  state: PalLearningState | null
  /** The daemon has no learning methods (an older Koko). */
  unsupported: boolean
  error: unknown
}

/** One Pal's learning switches and last runs, kept current. */
export function usePalLearning(palId: PalId | null | undefined): LearningView & { adopt: (state: PalLearningState) => void } {
  const status = useApp((s) => s.status)
  const [view, setView] = useState<{ palId: PalId | null; value: LearningView }>({ palId: null, value: { state: null, unsupported: false, error: null } })
  useEffect(() => {
    const client = getClient()
    if (!palId || !client || status !== 'open') return
    let alive = true
    const read = () => {
      client.call('pals.learning.get', { pal_id: palId }).then(
        (state) => { if (alive) setView({ palId, value: { state, unsupported: false, error: null } }) },
        (error) => { if (alive) setView((current) => ({ palId, value: { state: current.palId === palId ? current.value.state : null, unsupported: isMethodNotFound(error), error } })) },
      )
    }
    read()
    const off = client.onNotification(PALS_CHANGED_NOTIFICATION, (params) => {
      const changed = params && typeof params === 'object' ? (params as { pal_id?: string | null }).pal_id : null
      if (!changed || changed === palId) read()
    })
    return () => { alive = false; off() }
  }, [palId, status])
  const value = view.palId === palId ? view.value : { state: null, unsupported: false, error: null }
  return { ...value, adopt: (state) => setView({ palId: state.pal_id, value: { state, unsupported: false, error: null } }) }
}

export const setPalLearning = (params: PalsLearningSetParams): Promise<PalLearningState> => requireClient().call('pals.learning.set', params)

export const runPalReview = (palId: PalId): Promise<PalLearningState> => requireClient().call('pals.learning.run', { pal_id: palId })
