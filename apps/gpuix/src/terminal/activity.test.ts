import { expect, test } from 'bun:test'
import {
  clearTerminalAttention, createActivityTracker, markTerminalAttention, QUIET_MS, SUSTAINED_MS,
  subscribeTerminalAttention, terminalAttentionLabel, terminalAttentionOf, terminalNoticeBody,
} from './activity.ts'

test('a short command never earns a quiet notice', () => {
  const tracker = createActivityTracker()
  tracker.noteInput('t1', 0)
  tracker.noteOutput('t1', 50)
  tracker.noteOutput('t1', 120)
  expect(tracker.checkQuiet(120 + QUIET_MS)).toEqual([])
  // The stretch was consumed, not deferred: it stays silent forever.
  expect(tracker.checkQuiet(120 + QUIET_MS * 10)).toEqual([])
})

test('sustained output followed by quiet notifies once per episode', () => {
  const tracker = createActivityTracker()
  tracker.noteOutput('t1', 0)
  tracker.noteOutput('t1', SUSTAINED_MS)
  expect(tracker.checkQuiet(SUSTAINED_MS + QUIET_MS - 1)).toEqual([])
  expect(tracker.checkQuiet(SUSTAINED_MS + QUIET_MS)).toEqual([{ kind: 'quiet', terminalId: 't1' }])
  expect(tracker.checkQuiet(SUSTAINED_MS + QUIET_MS * 3)).toEqual([])
})

test('a silent long command counts from its Enter, but only once it prints', () => {
  const tracker = createActivityTracker()
  tracker.noteInput('t1', 0)
  // Nothing printed yet: no quiet notice no matter how long the silence.
  expect(tracker.checkQuiet(SUSTAINED_MS * 10)).toEqual([])
  tracker.noteOutput('t1', 600_000)
  expect(tracker.checkQuiet(600_000 + QUIET_MS)).toEqual([{ kind: 'quiet', terminalId: 't1' }])
})

test('typing into a running program does not restart its sustained clock', () => {
  const tracker = createActivityTracker()
  tracker.noteOutput('t1', 0)
  tracker.noteInput('t1', SUSTAINED_MS - 1000)
  tracker.noteOutput('t1', SUSTAINED_MS)
  expect(tracker.checkQuiet(SUSTAINED_MS + QUIET_MS)).toEqual([{ kind: 'quiet', terminalId: 't1' }])
})

test('a chatty server earns one notice, then must sustain a new stretch', () => {
  const tracker = createActivityTracker()
  tracker.noteOutput('t1', 0)
  tracker.noteOutput('t1', SUSTAINED_MS)
  expect(tracker.checkQuiet(SUSTAINED_MS + QUIET_MS)).toHaveLength(1)
  // A brief burst after the notice is a new, short episode: silent.
  tracker.noteOutput('t1', SUSTAINED_MS + QUIET_MS + 100)
  expect(tracker.checkQuiet(SUSTAINED_MS + QUIET_MS * 2 + 100)).toEqual([])
})

test('exit notifies with its outcome, once, and supersedes a pending quiet notice', () => {
  const tracker = createActivityTracker()
  tracker.noteOutput('t1', 0)
  tracker.noteOutput('t1', SUSTAINED_MS)
  expect(tracker.noteExit('t1', 2, SUSTAINED_MS + 1000)).toEqual({ kind: 'exited', terminalId: 't1', exitCode: 2, failed: true })
  expect(tracker.noteExit('t1', 2, SUSTAINED_MS + 2000)).toBeNull()
  expect(tracker.checkQuiet(SUSTAINED_MS + QUIET_MS * 2)).toEqual([])
  expect(tracker.hasExited('t1')).toBe(true)
})

test('a clean exit is not a failure, and an unknown code is not either', () => {
  const tracker = createActivityTracker()
  expect(tracker.noteExit('t1', 0, 0)).toEqual({ kind: 'exited', terminalId: 't1', exitCode: 0, failed: false })
  expect(tracker.noteExit('t2', null, 0)).toEqual({ kind: 'exited', terminalId: 't2', exitCode: null, failed: false })
})

test('a terminal the user closed themselves never notifies its exit', () => {
  const tracker = createActivityTracker()
  tracker.noteOutput('t1', 0)
  tracker.markUserClosed('t1')
  expect(tracker.noteExit('t1', 137, 1000)).toBeNull()
  // The tab closing itself after the program's own exit is not a user close:
  // the exit already notified, and a later duplicate stays a duplicate.
  expect(tracker.noteExit('t2', 0, 0)).not.toBeNull()
  tracker.markUserClosed('t2')
  expect(tracker.noteExit('t2', 0, 1000)).toBeNull()
})

test('closing a busy terminal earns no quiet notice from the silence after it', () => {
  const tracker = createActivityTracker()
  tracker.noteOutput('t1', 0)
  tracker.noteOutput('t1', SUSTAINED_MS)
  tracker.markUserClosed('t1')
  expect(tracker.checkQuiet(SUSTAINED_MS + QUIET_MS)).toEqual([])
})

test('notice bodies carry the outcome only, never output', () => {
  expect(terminalNoticeBody({ kind: 'quiet', terminalId: 't1' })).toBe('Looks finished')
  expect(terminalNoticeBody({ kind: 'exited', terminalId: 't1', exitCode: 0, failed: false })).toBe('Finished')
  expect(terminalNoticeBody({ kind: 'exited', terminalId: 't1', exitCode: 137, failed: true })).toBe('Failed with exit code 137')
})

test('attention marks a terminal until it is viewed', () => {
  let heard = 0
  const off = subscribeTerminalAttention(() => { heard++ })
  markTerminalAttention('t1', { outcome: 'failed', exitCode: 2 })
  expect(terminalAttentionOf('t1')).toEqual({ outcome: 'failed', exitCode: 2 })
  expect(terminalAttentionLabel(terminalAttentionOf('t1')!)).toBe('failed with exit code 2, not yet viewed')
  markTerminalAttention('t1', { outcome: 'failed', exitCode: 2 })
  expect(heard).toBe(1)
  clearTerminalAttention('t1')
  expect(terminalAttentionOf('t1')).toBeUndefined()
  expect(heard).toBe(2)
  off()
})
