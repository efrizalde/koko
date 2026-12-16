import { expect, test } from 'bun:test'
import { onceAt, timingFor, wallTime } from '../schedules/proposalTiming.ts'
import { sampleSchedule } from './scheduleSample.ts'
import { approvalHint, choices, editOrder, reviewOrder, facts, proposalDraft, reviewedHash, retainedEdits, reviewKey, scheduleHoldId, scheduleKey, scheduleTitle, validZone, waitingSchedule } from './scheduleProposal.ts'

const s = sampleSchedule()
const approved = { ...s, proposal: { ...s.proposal!, approved_hash: '1' } }

test('only the proposing thread on the live holder sees an unapproved row', () => {
  expect(waitingSchedule({ s }, 'thread', '')).toBe(s)
  expect(waitingSchedule({ s }, 'other', '')).toBeNull()
  expect(waitingSchedule({ s }, 'thread', 'remote')).toBeNull()
  expect(waitingSchedule({}, 'thread', '')).toBeNull()
  expect(waitingSchedule({ approved }, 'thread', '')).toBeNull()
  expect(waitingSchedule({ s: { ...s, unavailable: true } }, 'thread', '')).toBeNull()
  const changed = { ...approved, proposal: { ...approved.proposal, content_hash: '2' } }
  expect(waitingSchedule({ changed }, 'thread', '')).toBe(changed)
})

test('a revision remounts the review only, keeping the composer and its typing hold', () => {
  const revised = sampleSchedule(2)
  const draft = proposalDraft({ ...revised, permission_mode: 'supervised', name: 'Updated' }, { prompt: 'My unfinished edit' })
  expect(draft.prompt).toBe('My unfinished edit')
  expect(draft.permission_mode).toBe('supervised')
  expect(draft.name).toBe('Updated')
  expect(reviewKey(s)).not.toBe(reviewKey(revised))
  expect(scheduleHoldId('pane', s.proposal!.thread_id)).toBe(scheduleHoldId('pane', revised.proposal!.thread_id))
  expect(scheduleTitle).toBe('A schedule needs your approval')
})

test('approve only the reviewed hash, including after an inline save', () => {
  expect(proposalDraft(s).enabled).toBe(false)
  expect(reviewedHash(s, s)).toBe('1')
  const saved = sampleSchedule(2)
  expect(reviewedHash(saved, saved)).toBe('2')
  for (const row of [undefined, approved, saved, { ...s, proposal: { ...s.proposal!, content_hash: 'new' } }])
    expect(() => reviewedHash(s, row)).toThrow('changed')
})

test('digits, arrows, Return and Escape follow the visible actions', () => {
  expect(choices).toEqual(['Approve', 'Edit', 'Ask for changes', 'Reject'])
  expect(reviewOrder.map(i => choices[i])).toEqual(['Reject', 'Edit', 'Ask for changes', 'Approve'])
  for (const order of [editOrder, reviewOrder]) {
    order.forEach((i, position) => {
      expect(scheduleKey(String(i + 1), 0, order)).toEqual({ choose: i })
      expect(scheduleKey('enter', i, order)).toEqual({ choose: i })
      for (const key of ['left', 'up']) expect(scheduleKey(key, i, order)).toEqual({ move: order.at(position - 1)! })
      for (const key of ['right', 'down']) expect(scheduleKey(key, i, order)).toEqual({ move: order[(position + 1) % order.length]! })
    })
    expect(scheduleKey(String(order.length + 1), 0, order)).toBeNull()
    expect(scheduleKey('escape', 0, order)).toEqual({ back: true })
  }
})

test('a revision does not imply the person approved anything', () => {
  const revised = sampleSchedule(2).proposal!
  expect(approvalHint(revised)).toBe('Awaiting approval')
  expect(approvalHint({ ...revised, approved_hash: 'older' })).toContain('previous approval')
  expect(approvalHint(s.proposal!)).toBe('Awaiting approval')
})

test('timing and countdown use the proposal zone', () => {
  const next = '2026-12-16T04:59:00Z'
  const now = new Date('2026-12-16T04:45:00Z')
  const row = (timing: typeof s.timing) => facts({ ...s, timing }, next, now, 'This computer')
  expect(row(s.timing).when).toContain('Daily at')
  expect(row(s.timing).next).toMatch(/11:59.*in 14 min/)
  expect(row({ kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' }).when).toContain('Every weekday')
  expect(row({ kind: 'cron', expr: '*/5 * * * *' }).when).toContain('*/5')
  expect(row({ kind: 'once', at: next }).when).toMatch(/Once.*11:59.*Asia\/Jakarta/)
  expect(row({ kind: 'every_hours', hours: 3, from: next }).when).toContain('Every 3 hours')
})

test('a date spanning midnight uses the proposal zone, and editing tolerates partial zones', () => {
  const when = '2026-12-16T19:00:00Z'
  const info = facts(s, when, new Date(when), 'This computer')
  expect(info.day).toBe('17')
  expect(validZone('Asia/')).toBe(false)
  expect(validZone('Asia/Jakarta')).toBe(true)
  expect(validZone('')).toBe(true)
  expect(() => facts({ ...s, time_zone: 'Asia/' }, when, new Date(when), 'This computer')).not.toThrow()
})

test('inline execution changes apply only to the reviewed revision', () => {
  const edits = { model: 'different', effort: 'high', permission_mode: 'full-access', machine: { kind: 'any' }, thread_policy: 'continue', prompt: 'Keep this' } as const
  const draft = proposalDraft(s, edits)
  expect(draft.permission_mode).toBe('full-access')
  expect(facts(draft, undefined, new Date(), 'Local').where).toBe('Any available computer')
  expect(retainedEdits(edits)).toEqual({ prompt: 'Keep this' })
  const fixed = facts({ ...draft, machine: { kind: 'fixed', name: 'Desktop', machine_id: 'id' } }, undefined, new Date(), 'Local')
  expect(fixed.where).toBe('Desktop')
  expect(fixed.policy).toBe('Same thread')
})

test('execution facts flag every elevated mode', () => {
  for (const [permission_mode, label] of [['supervised', 'Supervised'], ['auto', 'Auto approval'], ['accept-edits', 'Accept edits'], ['full-access', 'Full access']] as const) {
    const info = facts({ ...s, permission_mode }, undefined, new Date(), 'This computer')
    expect(info.permission).toBe(label)
    expect(info.elevated).toBe(permission_mode !== 'supervised')
    expect(info.where).toBe('This computer')
    expect(info.agent).toBe('Claude Haiku 5.5 · Low')
    expect(info.policy).toBe('New thread')
  }
})

test('the panel preserves daily and weekly times and days on the way through cron', () => {
  const daily = timingFor('cron', s.timing, s.time_zone)
  expect(daily).toEqual({ kind: 'cron', expr: '59 11 * * *' })
  expect(timingFor('daily', daily, s.time_zone)).toEqual(s.timing)
  const weekly = { kind: 'weekly' as const, days: [0, 3, 6], time: '00:05' }
  const cron = timingFor('cron', weekly, s.time_zone)
  expect(cron).toEqual({ kind: 'cron', expr: '5 0 * * 0,3,6' })
  expect(timingFor('days', cron, s.time_zone)).toEqual(weekly)
  expect(timingFor('days', s.timing, s.time_zone)).toEqual({ kind: 'weekly', days: [1, 2, 3, 4, 5], time: '11:59' })
  // The full editor's More options switch keeps its weekday preset.
  expect(timingFor('cron', s.timing)).toEqual({ kind: 'cron', expr: '59 11 * * 1-5' })
})

test('once uses the selected zone for both directions, including midnight and fractional offsets', () => {
  const at = '2026-12-16T17:15:00Z'
  const once = { kind: 'once' as const, at }
  expect(wallTime(at, 'Asia/Jakarta')).toEqual({ date: '2026-12-17', time: '00:15' })
  expect(onceAt('2026-12-17', '00:15', 'Asia/Jakarta')).toBe(at)
  expect(onceAt('2026-12-16', '23:00', 'Asia/Kathmandu')).toBe(at)
  expect(timingFor('daily', once, 'America/New_York')).toEqual({ kind: 'daily', time: '12:15' })
  expect(timingFor('cron', once, 'Asia/Jakarta')).toEqual({ kind: 'cron', expr: '15 0 * * *' })
})

test('invalid dates, skipped times and repeated times cannot be saved as a different instant', () => {
  expect(onceAt('2026-02-30', '11:59', 'Asia/Jakarta')).toBeNull()
  expect(onceAt('2026-12-', '11:59', 'Asia/Jakarta')).toBeNull()
  expect(onceAt('2026-03-08', '02:30', 'America/New_York')).toBeNull()
  expect(onceAt('2026-11-01', '01:30', 'America/New_York')).toBeNull()
  expect(onceAt('2026-03-08', '03:30', 'America/New_York')).toBe('2026-03-08T07:30:00Z')
})
