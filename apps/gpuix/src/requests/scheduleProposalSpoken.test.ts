import { expect, test } from 'bun:test'
import {
  beginScheduleDecision, claimScheduleLine, deliverScheduleLine, endScheduleDecision,
  offerScheduleAsk, offerScheduleFailure, releaseScheduleLine, scheduleBusy, scheduleHeadId,
} from './scheduleProposalSpoken.ts'

let n = 0
const key = () => `proposal-${++n}`

test('one pane claims the ask, the owner leaving hands it to the remaining pane', () => {
  const k = key()
  offerScheduleAsk(k, 'Schedule proposal. Nightly. Choices: Approve, Edit, Ask for changes, Reject.')
  offerScheduleAsk(k, 'Schedule proposal. Nightly. Choices: Approve, Edit, Ask for changes, Reject.')
  const head = claimScheduleLine(k, 'pane-a')
  expect(head?.line).toContain('Nightly')
  expect(claimScheduleLine(k, 'pane-b')).toBeNull()
  releaseScheduleLine(k, 'pane-a')
  expect(claimScheduleLine(k, 'pane-b')?.id).toBe(head!.id)
})

test('answering before the fill drops the ask, a failure speaks fresh each attempt', async () => {
  const k = key()
  offerScheduleAsk(k, 'Schedule proposal. Nightly.')
  expect(beginScheduleDecision(k, 'Approving…')).toBe(true)
  expect(scheduleHeadId(k)).toBe(0)
  expect(beginScheduleDecision(k, 'Rejecting…')).toBe(false)
  expect(scheduleBusy(k)).toBe('Approving…')
  offerScheduleFailure(k, 'Approval failed. Review the latest proposal and try again.')
  endScheduleDecision(k)
  const first = claimScheduleLine(k, 'pane-a')!
  deliverScheduleLine(k, first.id)
  expect(claimScheduleLine(k, 'pane-b')).toBeNull()
  await Bun.sleep(650)
  expect(scheduleHeadId(k)).toBe(0)
  offerScheduleFailure(k, 'Approval failed. Review the latest proposal and try again.')
  const second = claimScheduleLine(k, 'pane-b')!
  expect(second.id).not.toBe(first.id)
  expect(second.line).toBe(first.line)
})

test('updated ask words supersede an undelivered line, other proposals stay independent', () => {
  const k = key()
  const other = key()
  offerScheduleAsk(k, 'Schedule proposal. Old name.')
  offerScheduleAsk(other, 'Schedule proposal. Other.')
  offerScheduleAsk(k, 'Schedule proposal. New name.')
  expect(claimScheduleLine(k, 'pane-a')?.line).toContain('New name')
  expect(claimScheduleLine(other, 'pane-a')?.line).toContain('Other')
})
