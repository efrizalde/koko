import { expect, test } from 'bun:test'
import { createCloseGuardClaim } from './closeGuardClaim.ts'

test('outside answer before the line fills claims the guard once', () => {
  const claim = createCloseGuardClaim()
  // Dialog asks canAct as canClose at press time, then onLeaving answers
  // before the exit ends and finish runs.
  expect(claim.canAct()).toBe(true)
  expect(claim.answer()).toBe(true)
  expect(claim.answered).toBe(true)
  expect(claim.begin()).toBe(false)
  expect(claim.finish()).toBe(true)
  expect(claim.finish()).toBe(false)
})

test('busy outside press is declined, then a fast failure can still be answered', () => {
  const claim = createCloseGuardClaim()
  expect(claim.begin()).toBe(true)
  expect(claim.canAct()).toBe(false)
  expect(claim.answer()).toBe(false)
  // The save or stop settles with a failure inside the would-be exit.
  claim.end()
  expect(claim.canAct()).toBe(true)
  expect(claim.begin()).toBe(true)
  claim.end()
  expect(claim.answer()).toBe(true)
})

test('terminal Close or Dont save wins over every later action', () => {
  const close = createCloseGuardClaim()
  expect(close.canAct()).toBe(true)
  expect(close.finish()).toBe(true)
  expect(close.begin()).toBe(false)
  expect(close.answer()).toBe(false)
  expect(close.canAct()).toBe(false)

  const discard = createCloseGuardClaim()
  expect(discard.answer()).toBe(true)
  expect(discard.begin()).toBe(false)
  expect(discard.finish()).toBe(true)
  expect(discard.canAct()).toBe(false)
})

test('files answer hands over to threads, then the next request resets', () => {
  const claim = createCloseGuardClaim()
  expect(claim.answer()).toBe(true)
  expect(claim.begin()).toBe(false)
  claim.nextPhase()
  expect(claim.answered).toBe(false)
  expect(claim.begin()).toBe(true)
  expect(claim.finish()).toBe(true)
  claim.nextPhase()
  expect(claim.answered).toBe(true)
  claim.reset()
  expect(claim.canAct()).toBe(true)
  expect(claim.finish()).toBe(true)
})
