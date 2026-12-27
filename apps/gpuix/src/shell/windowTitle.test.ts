import { expect, test } from 'bun:test'
import { composeWindowTitle, createWindowTitleWatcher, normalizeWindowTitleStatusEnabled, windowTitleStatus } from './windowTitleModel.ts'

test('the toggle defaults off and only a stored boolean turns it on', () => {
  expect(normalizeWindowTitleStatusEnabled(undefined)).toBe(false)
  expect(normalizeWindowTitleStatusEnabled('yes')).toBe(false)
  expect(normalizeWindowTitleStatusEnabled(true)).toBe(true)
  expect(normalizeWindowTitleStatusEnabled(false)).toBe(false)
})

test('status follows the open thread turn, waiting outranks working', () => {
  expect(windowTitleStatus({ threadStatus: 'running' })).toBe('Working')
  expect(windowTitleStatus({ threadStatus: 'awaiting-approval' })).toBe('Needs approval')
  expect(windowTitleStatus({ threadStatus: 'running', pendingApprovals: 1 })).toBe('Needs approval')
  expect(windowTitleStatus({ threadStatus: 'running', pendingQuestions: 1 })).toBe('Needs your input')
  expect(windowTitleStatus({ threadStatus: 'running', pendingApprovals: 1, pendingQuestions: 1 })).toBe('Needs approval')
})

test('the prefix clears when the turn ends, whatever is still listed as pending', () => {
  for (const threadStatus of ['idle', 'failed', 'archived', null, undefined]) {
    expect(windowTitleStatus({ threadStatus, pendingApprovals: 1, pendingQuestions: 1 })).toBeNull()
  }
})

test('the title prefixes status, thread, and project ahead of the plain title', () => {
  const base = { machine: 'fedora', enabled: true, status: 'Working' as const, threadTitle: 'Fix login', projectName: 'koko' }
  expect(composeWindowTitle(base)).toBe('Working · Fix login · koko · fedora · Koko')
  expect(composeWindowTitle({ ...base, status: 'Needs approval' })).toBe('Needs approval · Fix login · koko · fedora · Koko')
  expect(composeWindowTitle({ ...base, status: 'Needs your input', projectName: null })).toBe('Needs your input · Fix login · fedora · Koko')
  expect(composeWindowTitle({ ...base, threadTitle: '  ' })).toBe('Working · Untitled · koko · fedora · Koko')
  expect(composeWindowTitle({ ...base, threadTitle: 'Fix\nlogin  now' })).toBe('Working · Fix login now · koko · fedora · Koko')
})

test('off, settled, or no open thread keeps the plain title', () => {
  const base = { machine: 'fedora', enabled: true, status: 'Working' as const, threadTitle: 'Fix login', projectName: 'koko' }
  expect(composeWindowTitle({ ...base, enabled: false })).toBe('fedora · Koko')
  expect(composeWindowTitle({ ...base, status: null })).toBe('fedora · Koko')
  expect(composeWindowTitle({ machine: '', enabled: false, status: null })).toBe('Koko')
})

test('the watcher applies only when the title moves, and clearing applies once', () => {
  let title = 'fedora · Koko'
  const applied: string[] = []
  const stateListeners = new Set<() => void>()
  const toggleListeners = new Set<() => void>()
  const watcher = createWindowTitleWatcher({
    title: () => title,
    apply: (next) => applied.push(next),
    subscribe: (listener) => { stateListeners.add(listener); return () => { stateListeners.delete(listener) } },
    subscribeEnabled: (listener) => { toggleListeners.add(listener); return () => { toggleListeners.delete(listener) } },
  })
  const fire = (set: Set<() => void>) => { for (const listener of [...set]) listener() }
  fire(stateListeners)
  title = 'Working · Fix login · koko · fedora · Koko'
  fire(stateListeners)
  fire(stateListeners)
  title = 'fedora · Koko'
  fire(toggleListeners)
  fire(stateListeners)
  expect(applied).toEqual(['fedora · Koko', 'Working · Fix login · koko · fedora · Koko', 'fedora · Koko'])
  watcher.stop()
  title = 'Working · Fix login · koko · fedora · Koko'
  fire(stateListeners)
  expect(applied).toHaveLength(3)
})
