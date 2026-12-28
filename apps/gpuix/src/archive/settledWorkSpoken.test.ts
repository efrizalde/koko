import { expect, test } from 'bun:test'
import { settledStopResult, settledWorkSpoken } from './settledWorkSpoken.ts'

const vite = { pid: 10, name: 'vite' }

test('settled work speaks stopping over the last result, idle silent', () => {
  expect(settledWorkSpoken({ stopping: null, result: '' })).toBe('')
  expect(settledWorkSpoken({ stopping: 'Stopping vite.', result: 'Stopped node.' })).toBe('Stopping vite.')
  expect(settledWorkSpoken({ stopping: null, result: 'Stopped node.' })).toBe('Stopped node.')
})

test('stop result names the process, its subtree, and what still runs', () => {
  expect(settledStopResult({ target: vite, stopped: [10, 11, 12], skipped: [], remaining: [20] })).toBe(
    'Stopped vite and 2 processes below it. 1 process from this thread is still running.',
  )
  expect(settledStopResult({ target: vite, stopped: [10], skipped: [], remaining: [] })).toBe(
    'Stopped vite. Nothing from this thread is still running.',
  )
  expect(settledStopResult({ target: null, stopped: [10, 11], skipped: [], remaining: [] })).toBe(
    'Stopped 2 processes from this thread. Nothing from this thread is still running.',
  )
})

test('a surviving target is not claimed as stopped when only processes below it stop', () => {
  expect(settledStopResult({
    target: vite,
    stopped: [11, 12],
    skipped: [{ pid: 10, reason: 'It kept running after it was asked to stop and then killed.' }],
    remaining: [10],
  })).toBe(
    'vite did not stop. Stopped 2 processes below it. It kept running after it was asked to stop and then killed. 1 process from this thread is still running.',
  )
  expect(settledStopResult({ target: vite, stopped: [10, 11], skipped: [], remaining: [10] })).toBe(
    'vite did not stop. Stopped 1 process below it. 1 process from this thread is still running.',
  )
})

test('skipped reasons speak once each, exact, with the remaining count', () => {
  expect(settledStopResult({
    target: null,
    stopped: [10],
    skipped: [
      { pid: 11, reason: 'It kept running after it was asked to stop and then killed.' },
      { pid: 12, reason: 'It kept running after it was asked to stop and then killed.' },
    ],
    remaining: [11, 12],
  })).toBe(
    'Stopped 1 process from this thread. It kept running after it was asked to stop and then killed. 2 processes from this thread are still running.',
  )
  expect(settledStopResult({
    target: vite,
    stopped: [],
    skipped: [{ pid: 10, reason: "This thread didn't start it, or it already stopped" }],
    remaining: [20],
  })).toBe(
    "vite did not stop. This thread didn't start it, or it already stopped. 1 process from this thread is still running.",
  )
})

test('already stopped is not claimed as a fresh stop', () => {
  expect(settledStopResult({ target: vite, stopped: [], skipped: [], remaining: [] })).toBe('vite was already stopped.')
  expect(settledStopResult({ target: null, stopped: [], skipped: [], remaining: [] })).toBe('Nothing from this thread was still running.')
  expect(settledStopResult({ target: null, stopped: [], skipped: [], remaining: [10] })).toBe(
    'Nothing stopped. 1 process from this thread is still running.',
  )
})
