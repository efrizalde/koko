import { afterEach, expect, test } from 'bun:test'
import type { PlanStep } from '../../../../packages/koko-client/src/plan.ts'
import { claimPlanStrip, deliverPlanStrip, planStripKey, planStripLabelFor, planStripLine, releasePlanStrip, resetPlanStripSpoken, type PlanStripLabel } from './planStripSpoken.ts'

afterEach(resetPlanStripSpoken)

const step = (id: string, text: string, status: PlanStep['status'], active?: string): PlanStep => ({ id, text, status, active })

test('the line names the done count and the step in hand, next, or all done', () => {
  expect(planStripLine([step('1', 'Read the code', 'done'), step('2', 'Run the tests', 'running', 'Running the tests'), step('3', 'Write the summary', 'pending')]))
    .toBe('Tasks, 1 of 3 done. Now: Running the tests.')
  expect(planStripLine([step('1', 'Read the code', 'done'), step('2', 'Run the tests', 'pending')]))
    .toBe('Tasks, 1 of 2 done. Next: Run the tests.')
  expect(planStripLine([step('1', 'Read the code', 'done'), step('2', 'Run the tests', 'done')]))
    .toBe('All 2 tasks done.')
  expect(planStripLine([step('1', 'Read the code', 'done')])).toBe('All 1 task done.')
})

test('one pane claims the line, a leaving owner hands it over, delivered never repeats', () => {
  const key = planStripKey('thread-handover', 'turn-1')
  const line = 'Tasks, 1 of 3 done. Now: Running the tests.'
  expect(claimPlanStrip(key, line, 'pane-a')).toBe('pending')
  expect(claimPlanStrip(key, line, 'pane-b')).toBe('other')
  // The owner leaves before delivery, so the remaining pane speaks.
  releasePlanStrip(key, 'pane-a')
  expect(claimPlanStrip(key, line, 'pane-b')).toBe('pending')
  expect(deliverPlanStrip(key, line, 'pane-a')).toBe(false)
  expect(deliverPlanStrip(key, line, 'pane-b')).toBe(true)
  // Returning to the thread stays silent in either pane.
  releasePlanStrip(key, 'pane-b')
  expect(claimPlanStrip(key, line, 'pane-a')).toBe('other')
  expect(claimPlanStrip(key, line, 'pane-b')).toBe('delivered')
})

test('machine, thread, and turn identity stay independent', () => {
  const line = 'Tasks, 0 of 2 done. Now: Reading the code.'
  expect(claimPlanStrip(planStripKey('thread-same', 'turn-1'), line, 'pane-a')).toBe('pending')
  // The same thread id on another machine is a different plan.
  expect(claimPlanStrip(planStripKey('thread-same', 'turn-1', 'machine-1'), line, 'pane-a')).toBe('pending')
  // The next turn on the same thread speaks its own first step again.
  expect(claimPlanStrip(planStripKey('thread-same', 'turn-2'), line, 'pane-a')).toBe('pending')
})

test('rapid steps coalesce before the fill and hold after it', () => {
  const key = planStripKey('thread-rapid', 'turn-1')
  const first = 'Tasks, 0 of 3 done. Now: Reading the code.'
  const second = 'Tasks, 1 of 3 done. Now: Running the tests.'
  const third = 'Tasks, 2 of 3 done. Now: Writing the summary.'
  // Before the fill, the newest step replaces the stale one with its owner.
  expect(claimPlanStrip(key, first, 'pane-a', 1000)).toBe('pending')
  expect(claimPlanStrip(key, second, 'pane-b', 1010)).toBe('other')
  expect(claimPlanStrip(key, second, 'pane-a', 1010)).toBe('pending')
  expect(deliverPlanStrip(key, first, 'pane-a', 1050)).toBe(false)
  expect(deliverPlanStrip(key, second, 'pane-a', 1050)).toBe(true)
  // During the hold the next step waits instead of clearing the filled line.
  expect(claimPlanStrip(key, third, 'pane-a', 1100)).toBe('held')
  expect(claimPlanStrip(key, third, 'pane-b', 1100)).toBe('held')
  // After the hold, whichever pane claims first speaks the newest step.
  expect(claimPlanStrip(key, third, 'pane-b', 1700)).toBe('pending')
  expect(claimPlanStrip(key, third, 'pane-a', 1700)).toBe('other')
  expect(deliverPlanStrip(key, third, 'pane-b', 1750)).toBe(true)
})

test('a step that changes while away speaks on return, the same step does not', () => {
  const key = planStripKey('thread-away', 'turn-1')
  const first = 'Tasks, 0 of 2 done. Now: Reading the code.'
  const second = 'All 2 tasks done.'
  expect(claimPlanStrip(key, first, 'pane-a', 1000)).toBe('pending')
  expect(deliverPlanStrip(key, first, 'pane-a', 1050)).toBe(true)
  releasePlanStrip(key, 'pane-a')
  // Back after the hold with the same step: silent. With a newer step: speaks.
  expect(claimPlanStrip(key, first, 'pane-a', 2000)).toBe('delivered')
  expect(claimPlanStrip(key, second, 'pane-a', 2000)).toBe('pending')
  expect(deliverPlanStrip(key, second, 'pane-a', 2050)).toBe(true)
})

test('switching A to B to A in one mounted strip never re-speaks the delivered line', () => {
  const a = planStripKey('thread-switch-a', 'turn-1')
  const b = planStripKey('thread-switch-b', 'turn-1')
  const line = 'Tasks, 0 of 2 done. Now: Reading the code.'
  let label: PlanStripLabel | null = null
  expect(claimPlanStrip(a, line, 'strip', 1000)).toBe('pending')
  label = { key: a, line }
  expect(deliverPlanStrip(a, line, 'strip', 1050)).toBe(true)
  expect(planStripLabelFor(label, a)?.line).toBe(line)
  // Switching to B consumes A's label before B claims its own line.
  label = planStripLabelFor(label, b)
  expect(label).toBeNull()
  expect(claimPlanStrip(b, line, 'strip', 2000)).toBe('pending')
  label = { key: b, line }
  expect(deliverPlanStrip(b, line, 'strip', 2050)).toBe(true)
  // Back to A: B's label is consumed and A is already delivered, silent.
  label = planStripLabelFor(label, a)
  expect(label).toBeNull()
  expect(claimPlanStrip(a, line, 'strip', 3000)).toBe('delivered')
  expect(planStripLabelFor(label, a)).toBeNull()
})
