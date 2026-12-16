import type { ScheduleDraft } from '../../../../packages/koko-client/src/types.ts'
import type { ListedSchedule } from '../schedules/homes.ts'
import { countdown, fullWhen, proposalReview, timingPhrase } from '../schedules/format.ts'

export const scheduleTitle = 'A schedule needs your approval'
export const scheduleHoldId = (pane: string, thread: string) => `schedule:${pane}:${thread}`

export function waitingSchedule(rows: Record<string, ListedSchedule>, thread: string, holder: string) {
  return Object.values(rows).find(s => s.holder === holder && !s.unavailable &&
    s.proposal?.thread_id === thread && proposalReview(s, s.provider.kind)) ?? null
}

export const reviewKey = (s: ListedSchedule) => JSON.stringify([s.id, s.proposal?.revision, s.proposal?.content_hash, s.name])

export function reviewedHash(seen: ListedSchedule, current?: ListedSchedule) {
  if (!current || current.unavailable || !seen.proposal || seen.holder !== current.holder ||
      current.proposal?.approved_hash === seen.proposal.content_hash || reviewKey(seen) !== reviewKey(current))
    throw new Error('The schedule changed. Review the latest proposal before approving.')
  return seen.proposal.content_hash
}

// Send the holder's own project and machine references, without the list's display translations.
export type InlineEdits = Partial<Pick<ScheduleDraft, 'name' | 'timing' | 'prompt'>>

export function proposalDraft(s: ListedSchedule, edits: InlineEdits = {}): ScheduleDraft {
  const { name, prompt, project_id, provider, model, effort, permission_mode, machine, timing, time_zone,
    thread_policy, delivery, missed, pre_run_check, script } = s
  return { name, prompt, project_id, provider, model, effort, permission_mode, machine, timing, time_zone,
    thread_policy, delivery, missed, pre_run_check, script, ...edits, enabled: false }
}

export function facts(s: ScheduleDraft, next: string | undefined, now: Date, home: string) {
  const zone = s.time_zone
  const when = s.timing.kind === 'once' ? 'Once on ' + fullWhen(s.timing.at, zone) : timingPhrase(s.timing)
  const where = s.machine.kind === 'fixed' ? s.machine.name : s.machine.kind === 'any' ? 'Any available computer' : home
  const policy = { new_each: 'New thread each run', continue: 'Continue the same thread', fresh_session: 'Fresh session in the same thread' }
  const mode = s.permission_mode ?? 'supervised'
  return {
    when: [when[0]!.toUpperCase() + when.slice(1), zone].filter(Boolean).join(' · '),
    next: next ? `Next run: ${fullWhen(next, zone)} (${countdown(next, now)})` : '',
    how: [where, s.model || s.provider.kind, s.effort, policy[s.thread_policy]].filter(Boolean).join(' · '),
    permission: { supervised: 'Supervised', auto: 'Auto', 'accept-edits': 'Accept edits', 'full-access': 'Full access' }[mode],
    elevated: mode !== 'supervised',
  }
}

export const choices = ['Approve', 'Edit', 'Ask for changes', 'Reject']
export function scheduleKey(key: string, index: number, count: number) {
  if (key === 'up' || key === 'down') return { move: (index + (key === 'up' ? -1 : 1) + count) % count }
  if (key === 'enter') return { choose: index }
  if (/^[1-9]$/.test(key) && Number(key) <= count) return { choose: Number(key) - 1 }
  if (key === 'escape') return { back: true }
  return null
}
