import { expect, test } from 'bun:test'
import {
  beginExpiredNoticeAction,
  claimExpiredNoticeLine,
  expiredNoticeLine,
  finishExpiredNoticeLine,
  markExpiredNoticeDelivered,
  offerExpiredNotice,
  offerExpiredNoticeResult,
  releaseExpiredNoticeAction,
  releaseExpiredNoticeLine,
} from './expiredNoticeSpoken.ts'

const drain = (owner: symbol, threadId = 'thread') => {
  const line = claimExpiredNoticeLine(owner, threadId)
  if (!line) return null
  markExpiredNoticeDelivered(owner, line.id)
  finishExpiredNoticeLine(owner, line.id)
  return line.text
}

test('the spoken line matches the notice title and hint', () => {
  expect(expiredNoticeLine({ pendingOnly: true, count: 1 })).toBe('Your typed answer is saved. Restore them into the composer to review and send.')
  expect(expiredNoticeLine({ pendingOnly: false, count: 1 })).toBe('A question expired. Your typed answers are saved. Restore them into the composer to review and send.')
  expect(expiredNoticeLine({ pendingOnly: false, count: 2 })).toBe('Some questions expired. Your typed answers are saved. Restore them into the composer to review and send.')
})

test('one pane claims the notice, a returning pane stays silent, a wider set speaks again', () => {
  const a = Symbol('a'), b = Symbol('b')
  expect(offerExpiredNotice('thread', ['q1'], false)).toBe(true)
  expect(offerExpiredNotice('thread', ['q1'], false)).toBe(false)
  expect(claimExpiredNoticeLine(a, 'thread')?.text).toContain('A question expired.')
  expect(claimExpiredNoticeLine(b, 'thread')).toBeNull()
  expect(drain(a)).toContain('A question expired.')
  expect(offerExpiredNotice('thread', ['q1'], false)).toBe(false)
  expect(claimExpiredNoticeLine(b, 'thread')).toBeNull()
  expect(offerExpiredNotice('thread', ['q2', 'q1'], false)).toBe(true)
  expect(drain(b)).toContain('Some questions expired.')
})

test('an owner leaving before delivery hands the line to the remaining pane', () => {
  const a = Symbol('a'), b = Symbol('b')
  offerExpiredNotice('thread', ['q3'], true)
  const line = claimExpiredNoticeLine(a, 'thread')!
  expect(claimExpiredNoticeLine(b, 'thread')).toBeNull()
  releaseExpiredNoticeLine(a, line.id)
  expect(claimExpiredNoticeLine(b, 'thread')?.id).toBe(line.id)
  expect(drain(b)).toContain('Your typed answer is saved.')
})

test('an owner leaving after delivery does not repeat the line', () => {
  const a = Symbol('a'), b = Symbol('b')
  offerExpiredNoticeResult('thread', 'Answers restored into the composer.')
  const line = claimExpiredNoticeLine(a, 'thread')!
  markExpiredNoticeDelivered(a, line.id)
  releaseExpiredNoticeLine(a, line.id)
  expect(claimExpiredNoticeLine(b, 'thread')).toBeNull()
})

test('results queue in order and a repeated failed restore speaks again', () => {
  const a = Symbol('a')
  offerExpiredNoticeResult('thread', 'Answers could not be restored yet. They stay saved.')
  offerExpiredNoticeResult('thread', 'Answers could not be restored yet. They stay saved.')
  expect(drain(a)).toBe('Answers could not be restored yet. They stay saved.')
  expect(drain(a)).toBe('Answers could not be restored yet. They stay saved.')
  expect(drain(a)).toBeNull()
})

test('the first Restore or Dismiss wins across panes until a failed restore releases it', () => {
  expect(beginExpiredNoticeAction(['q4'])).toBe(true)
  expect(beginExpiredNoticeAction(['q4'])).toBe(false)
  releaseExpiredNoticeAction(['q4'])
  expect(beginExpiredNoticeAction(['q4'])).toBe(true)
  expect(beginExpiredNoticeAction(['q5'])).toBe(true)
})

test('a line waits for its own thread instead of speaking in another', () => {
  const a = Symbol('a')
  offerExpiredNotice('away-thread', ['q6'], false)
  expect(claimExpiredNoticeLine(a, 'thread')).toBeNull()
  expect(drain(a, 'away-thread')).toContain('A question expired.')
})
