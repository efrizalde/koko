import { expect, test } from 'bun:test'
import {
  beginScheduleDecision, claimScheduleLine, deliverScheduleLine, endScheduleDecision,
  offerScheduleAsk, offerScheduleFailure, registerSchedulePane, releaseScheduleLine, scheduleBusy, scheduleBusyOwner, scheduleHeadId, unregisterSchedulePane,
} from './scheduleProposalSpoken.ts'

let n = 0
const key = () => `proposal-${++n}`

test('one pane claims the ask, the owner leaving hands it to the remaining pane', () => {
  const k = key()
  offerScheduleAsk(k, 'rev-1', 'Schedule proposal. Nightly. Choices: Approve, Edit, Ask for changes, Reject.')
  offerScheduleAsk(k, 'rev-1', 'Schedule proposal. Nightly. Choices: Approve, Edit, Ask for changes, Reject.')
  const head = claimScheduleLine(k, 'pane-a')
  expect(head?.line).toContain('Nightly')
  expect(claimScheduleLine(k, 'pane-b')).toBeNull()
  releaseScheduleLine(k, 'pane-a')
  expect(claimScheduleLine(k, 'pane-b')?.id).toBe(head!.id)
})

test('answering before the fill drops the ask, a failure speaks fresh each attempt', async () => {
  const k = key()
  offerScheduleAsk(k, 'rev-1', 'Schedule proposal. Nightly.')
  const token = beginScheduleDecision(k, 'Approving…', 'pane-a')
  expect(token).toBeGreaterThan(0)
  expect(scheduleHeadId(k)).toBe(0)
  expect(beginScheduleDecision(k, 'Rejecting…', 'pane-b')).toBe(0)
  expect(scheduleBusy(k)).toBe('Approving…')
  offerScheduleFailure(k, 'Approval failed. Review the latest proposal and try again.')
  endScheduleDecision(k, token)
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
  offerScheduleAsk(k, 'rev-1', 'Schedule proposal. Old name.')
  offerScheduleAsk(other, 'rev-1', 'Schedule proposal. Other.')
  offerScheduleAsk(k, 'rev-1', 'Schedule proposal. New name.')
  expect(claimScheduleLine(k, 'pane-a')?.line).toContain('New name')
  expect(claimScheduleLine(other, 'pane-a')?.line).toContain('Other')
})

test('a revision arriving during a decision stays locked, failure speaks, then the new ask offers', async () => {
  const k = key()
  registerSchedulePane(k, 'pane-a')
  registerSchedulePane(k, 'pane-b')
  offerScheduleAsk(k, 'rev-1', 'Schedule proposal. Revision 1.')
  const token = beginScheduleDecision(k, 'Approving…', 'pane-a')
  expect(token).toBeGreaterThan(0)
  expect(scheduleBusyOwner(k)).toBe('pane-a')
  // Revision 2 arrives while revision 1 is deciding. Its ask waits and no second
  // decision can start over the first.
  offerScheduleAsk(k, 'rev-2', 'Schedule proposal. Revision 2.')
  expect(scheduleHeadId(k)).toBe(0)
  expect(beginScheduleDecision(k, 'Rejecting…', 'pane-b')).toBe(0)
  expect(scheduleBusy(k)).toBe('Approving…')
  // The pressing pane leaves. The remaining pane takes the live busy row over.
  unregisterSchedulePane(k, 'pane-a')
  expect(scheduleBusyOwner(k)).toBe('pane-b')
  offerScheduleFailure(k, 'Approval failed. Review the latest proposal and try again.')
  endScheduleDecision(k, token)
  expect(scheduleBusy(k)).toBe('')
  const failure = claimScheduleLine(k, 'pane-b')!
  expect(failure.line).toContain('Approval failed')
  deliverScheduleLine(k, failure.id)
  // Busy cleared, so the card offers revision 2 again. It queues behind the held
  // failure line and speaks after it.
  offerScheduleAsk(k, 'rev-2', 'Schedule proposal. Revision 2.')
  expect(claimScheduleLine(k, 'pane-b')).toBeNull()
  await Bun.sleep(650)
  expect(claimScheduleLine(k, 'pane-b')?.line).toContain('Revision 2')
  unregisterSchedulePane(k, 'pane-b')
})

test('a stale decision token cannot clear a newer decision', () => {
  const k = key()
  const first = beginScheduleDecision(k, 'Approving…', 'pane-a')
  endScheduleDecision(k, first)
  const second = beginScheduleDecision(k, 'Rejecting…', 'pane-b')
  endScheduleDecision(k, first)
  expect(scheduleBusy(k)).toBe('Rejecting…')
  endScheduleDecision(k, second)
  expect(scheduleBusy(k)).toBe('')
})
