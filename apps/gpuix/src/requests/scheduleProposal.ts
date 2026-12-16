import type { ScheduleDraft } from '../../../../packages/koko-client/src/types.ts'
import type { ListedSchedule } from '../schedules/homes.ts'
import { formatEffort, PROVIDER_LABEL } from '../shared/lib/format.ts'
import { clockLabel, countdown, fullWhen, proposalReview, timingPhrase } from '../schedules/format.ts'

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
export type InlineEdits = Partial<Pick<ScheduleDraft, 'name' | 'timing' | 'prompt' | 'model' | 'effort' | 'permission_mode' | 'machine' | 'thread_policy' | 'time_zone'>>

// A revision keeps the person's text and timing. Never carry an old permission or target into a new review.
export function retainedEdits(edits: InlineEdits): InlineEdits {
  const kept: InlineEdits = {}
  if (edits.name !== undefined) kept.name = edits.name
  if (edits.prompt !== undefined) kept.prompt = edits.prompt
  if (edits.timing) kept.timing = edits.timing
  if (edits.time_zone !== undefined) kept.time_zone = edits.time_zone
  return kept
}

export function proposalDraft(s: ListedSchedule, edits: InlineEdits = {}): ScheduleDraft {
  const { name, prompt, project_id, provider, model, effort, permission_mode, machine, timing, time_zone,
    thread_policy, delivery, missed, pre_run_check, script } = s
  return { name, prompt, project_id, provider, model, effort, permission_mode, machine, timing, time_zone,
    thread_policy, delivery, missed, pre_run_check, script, ...edits, enabled: false }
}

// While someone types a zone, never hand a partial IANA identifier to Intl.
export function validZone(zone: string) {
  if (!zone) return true
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export const permissionLabels = { supervised: 'Supervised', auto: 'Auto approval', 'accept-edits': 'Accept edits', 'full-access': 'Full access' }

export function agentLabel(s: ScheduleDraft, display?: string) {
  const id = s.model
  const model = display || id?.replace(/^claude-(haiku|sonnet|opus)-(\d+)-(\d+)$/, (_, family, major, minor) =>
    `Claude ${family[0].toUpperCase()}${family.slice(1)} ${major}.${minor}`) || PROVIDER_LABEL[s.provider.kind] || s.provider.kind
  return [model, s.effort && formatEffort(s.effort)].filter(Boolean).join(' · ')
}

export function facts(s: ScheduleDraft, next: string | undefined, now: Date, home: string) {
  const zone = validZone(s.time_zone) ? s.time_zone : ''
  const parts = next ? new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: zone || undefined }).formatToParts(new Date(next)) : []
  const when = s.timing.kind === 'daily' ? 'Daily at ' + clockLabel(s.timing.time)
    : s.timing.kind === 'once' ? 'Once on ' + fullWhen(s.timing.at, zone) : timingPhrase(s.timing)
  const where = s.machine.kind === 'fixed' ? s.machine.name : s.machine.kind === 'any' ? 'Any available computer' : home
  const mode = s.permission_mode ?? 'supervised'
  return {
    month: parts.find(part => part.type === 'month')?.value,
    day: parts.find(part => part.type === 'day')?.value,
    when: [when[0]!.toUpperCase() + when.slice(1), zone].filter(Boolean).join(' · '),
    next: next ? `Next run: ${fullWhen(next, zone)} (${countdown(next, now)})` : '',
    where,
    agent: agentLabel(s),
    policy: threadPolicies[s.thread_policy],
    permission: permissionLabels[mode],
    elevated: mode !== 'supervised',
  }
}

export const threadPolicies = {
  new_each: 'New thread',
  continue: 'Same thread',
  fresh_session: 'Fresh session',
}

export const choices = ['Approve', 'Edit', 'Ask for changes', 'Reject']
// Digits belong to actions. Arrow keys follow their position on screen.
export const reviewOrder = [3, 1, 2, 0] as const
export const editOrder = [1, 0] as const

export function scheduleKey(key: string, index: number, order: readonly number[]) {
  const direction = key === 'left' || key === 'up' ? -1 : key === 'right' || key === 'down' ? 1 : 0
  if (direction) return { move: order[(order.indexOf(index) + direction + order.length) % order.length]! }
  if (key === 'enter') return { choose: index }
  if (/^[1-9]$/.test(key) && order.includes(Number(key) - 1)) return { choose: Number(key) - 1 }
  if (key === 'escape') return { back: true }
  return null
}

export function approvalHint(proposal: NonNullable<ListedSchedule['proposal']>) {
  if (proposal.approved_hash && proposal.approved_hash !== proposal.content_hash) return 'Your previous approval doesn’t cover these changes.'
  return 'Awaiting approval'
}
