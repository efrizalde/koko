// Which agent events announce, by alert kind (`agentToasts.ts` routes on
// this). Routing keys off the kind, never the turn outcome alone, so a
// failure or a question is never read as a plain finish.
export type AgentNoticeKind = 'done' | 'failed' | 'blocked' | 'resumed'

export interface AgentNoticePrefs {
  /** The daemon's `notifications` switch. */
  enabled: boolean
  /** The daemon's `notifications_needs_you_only` switch: finished turns stay quiet. */
  needsYouOnly: boolean
}

export function agentNoticeAllowed(kind: AgentNoticeKind, prefs: AgentNoticePrefs): boolean {
  if (!prefs.enabled) return false
  // Only a plain finish is skipped. Approvals and questions (`blocked`),
  // failures, and a waiting thread going again still announce.
  return !(prefs.needsYouOnly && kind === 'done')
}
