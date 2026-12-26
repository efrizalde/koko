import { STALE_DETAIL, STALE_LABEL } from '../../../../packages/koko-client/src/recap.ts'

/** The empty state's title, shared so speech and screen cannot drift. */
export const NO_RECAP_YET = 'No recap yet'

export type RecapSpokenView = {
  kind: 'loading' | 'unavailable' | 'empty' | 'ready'
  generating?: boolean
  error?: string | null
}

/**
 * Spoken summary for the recap pane. Loading and generating speak because
 * their visible lines carry no live role, a failed load stays silent beside
 * its alert, and a settled recap names its meta line and stale state so a
 * generation finishing, or a new turn marking it stale, re-announces.
 */
export function recapSpoken(view: RecapSpokenView, meta: string | null, stale: boolean): string {
  if (view.kind === 'loading') return 'Loading recap.'
  if (view.kind === 'unavailable') return ''
  if (view.generating) return 'Generating recap.'
  if (view.error) return view.error
  if (view.kind === 'empty') return `${NO_RECAP_YET}.`
  const ready = meta ? `Recap ready. ${meta}.` : 'Recap ready.'
  return stale ? `${ready} ${STALE_LABEL}. ${STALE_DETAIL}.` : ready
}
