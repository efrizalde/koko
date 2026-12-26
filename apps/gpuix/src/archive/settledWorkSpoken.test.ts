import { expect, test } from 'bun:test'
import { settledStopResult, settledWorkSpoken } from './settledWorkSpoken.ts'

test('settled work speaks stopping over the last result, idle silent', () => {
  expect(settledWorkSpoken({ stopping: null, result: '' })).toBe('')
  expect(settledWorkSpoken({ stopping: 'Stopping vite.', result: 'Stopped node.' })).toBe('Stopping vite.')
  expect(settledWorkSpoken({ stopping: null, result: 'Stopped node.' })).toBe('Stopped node.')
})

test('stop result names the process, its subtree, and what still runs', () => {
  expect(settledStopResult({ target: 'vite', stopped: 3, skipped: [], remaining: 1 })).toBe(
    'Stopped vite and 2 processes below it. 1 process from this thread is still running.',
  )
  expect(settledStopResult({ target: 'vite', stopped: 1, skipped: [], remaining: 0 })).toBe(
    'Stopped vite. Nothing from this thread is still running.',
  )
  expect(settledStopResult({ target: null, stopped: 2, skipped: [], remaining: 0 })).toBe(
    'Stopped 2 processes from this thread. Nothing from this thread is still running.',
  )
})

test('skipped reasons speak once each, exact, with the remaining count', () => {
  expect(settledStopResult({
    target: null,
    stopped: 1,
    skipped: ['It kept running after it was asked to stop and then killed.', 'It kept running after it was asked to stop and then killed.'],
    remaining: 2,
  })).toBe(
    'Stopped 1 process from this thread. It kept running after it was asked to stop and then killed. 2 processes from this thread are still running.',
  )
  expect(settledStopResult({ target: 'vite', stopped: 0, skipped: ["This thread didn't start it, or it already stopped"], remaining: 1 })).toBe(
    "vite did not stop. This thread didn't start it, or it already stopped. 1 process from this thread is still running.",
  )
})

test('already stopped is not claimed as a fresh stop', () => {
  expect(settledStopResult({ target: 'vite', stopped: 0, skipped: [], remaining: 0 })).toBe('vite was already stopped.')
  expect(settledStopResult({ target: null, stopped: 0, skipped: [], remaining: 0 })).toBe('Nothing from this thread was still running.')
  expect(settledStopResult({ target: null, stopped: 0, skipped: [], remaining: 1 })).toBe(
    'Nothing stopped. 1 process from this thread is still running.',
  )
})
