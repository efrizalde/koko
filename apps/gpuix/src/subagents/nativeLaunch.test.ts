import { expect, test } from 'bun:test'
import { nativeLaunchState } from './nativeLaunch.ts'

test('a native launch without a child settles with its tool call', () => {
  const call = { complete: true, isError: false }
  expect(nativeLaunchState(undefined, undefined, call)).toEqual({ phase: 'done', word: 'done' })
  expect(nativeLaunchState(undefined, undefined, { ...call, isError: true }).phase).toBe('failed')
  expect(nativeLaunchState(undefined, undefined, { ...call, complete: false }).phase).toBe('working')
})

test('a tracked task outlives the launch call', () => {
  const call = { complete: true, isError: false }
  expect(nativeLaunchState(undefined, 'running', call).phase).toBe('working')
  expect(nativeLaunchState(undefined, 'interrupted', call).phase).toBe('stopped')
  expect(nativeLaunchState(undefined, 'completed').phase).toBe('done')
})
