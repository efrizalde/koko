import { expect, test } from 'bun:test'
import { cloneProjectSpoken } from './cloneProjectSpoken.ts'

const clone = (over: object) => ({ name: 'koko', status: 'cloning', ...over }) as never

test('clone dialog stays silent while idle', () => {
  expect(cloneProjectSpoken({ busy: false, error: '', clones: [] })).toBe('')
})

test('clone dialog speaks starting, then the clone by name without progress numbers', () => {
  expect(cloneProjectSpoken({ busy: true, error: '', clones: [] })).toBe('Starting clone.')
  const early = cloneProjectSpoken({ busy: false, error: '', clones: [clone({ progress: { phase: 'fetching', percent: 12, bytes_done: 1024, bytes_per_sec: 512 } })] })
  const late = cloneProjectSpoken({ busy: false, error: '', clones: [clone({ progress: { phase: 'fetching', percent: 87, bytes_done: 9999, bytes_per_sec: 2048 } })] })
  expect(early).toBe('Cloning koko.')
  expect(late).toBe(early)
  expect(cloneProjectSpoken({ busy: false, error: '', clones: [clone({ progress: { phase: 'checking-out', percent: 99 } })] })).toBe('Checking out koko.')
})

test('clone dialog speaks added, the failure line, and the dialog error', () => {
  expect(cloneProjectSpoken({ busy: false, error: '', clones: [clone({ status: 'done' })] })).toBe('Added koko.')
  expect(cloneProjectSpoken({ busy: false, error: '', clones: [clone({ status: 'failed', problem: { hint: 'That address needs a sign-in.' } })] })).toBe('koko: That address needs a sign-in.')
  expect(cloneProjectSpoken({ busy: false, error: 'Could not read the clones', clones: [clone({})] })).toBe('Could not read the clones. Cloning koko.')
})
