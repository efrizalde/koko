import { expect, test } from 'bun:test'
import { agentNoticeAllowed } from './agentNoticeModel.ts'

test('needs-you only skips a finished turn and keeps approvals, questions, and failures', () => {
  const prefs = { enabled: true, needsYouOnly: true }
  expect(agentNoticeAllowed('done', prefs)).toBe(false)
  // `blocked` covers both an approval request and a question.
  expect(agentNoticeAllowed('blocked', prefs)).toBe(true)
  expect(agentNoticeAllowed('failed', prefs)).toBe(true)
  expect(agentNoticeAllowed('resumed', prefs)).toBe(true)
})

test('with needs-you only off, every kind announces as today', () => {
  const prefs = { enabled: true, needsYouOnly: false }
  for (const kind of ['done', 'failed', 'blocked', 'resumed'] as const) {
    expect(agentNoticeAllowed(kind, prefs)).toBe(true)
  }
})

test('agent notifications off silences every kind either way', () => {
  for (const needsYouOnly of [false, true]) {
    for (const kind of ['done', 'failed', 'blocked', 'resumed'] as const) {
      expect(agentNoticeAllowed(kind, { enabled: false, needsYouOnly })).toBe(false)
    }
  }
})
