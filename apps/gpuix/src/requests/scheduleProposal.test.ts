import { expect, test } from 'bun:test'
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
  expect(approvalHint(revised)).toBe('This revision needs your approval before it can run.')
  expect(approvalHint({ ...revised, approved_hash: 'older' })).toContain('previous approval')
  expect(approvalHint(s.proposal!)).toBe('Won’t run until you approve.')
})

test('timing and countdown use the proposal zone', () => {
  const next = '2026-12-16T04:59:00Z'
  const now = new Date('2026-12-16T04:45:00Z')
  const row = (timing: typeof s.timing) => facts({ ...s, timing }, next, now, 'This computer')
  expect(row(s.timing).when).toContain('Every day at')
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
  expect(fixed.policy).toBe('Continue the same thread')
})

test('execution facts flag every elevated mode', () => {
  for (const [permission_mode, label] of [['supervised', 'Supervised'], ['auto', 'Auto approval'], ['accept-edits', 'Accept edits'], ['full-access', 'Full access']] as const) {
    const info = facts({ ...s, permission_mode }, undefined, new Date(), 'This computer')
    expect(info.permission).toBe(label)
    expect(info.elevated).toBe(permission_mode !== 'supervised')
    expect(info.where).toBe('This computer')
    expect(info.agent).toBe('claude-haiku-5-5 · low effort')
    expect(info.policy).toBe('New thread per run')
  }
})
