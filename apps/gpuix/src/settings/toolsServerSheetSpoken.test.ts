import { expect, test } from 'bun:test'
import { toolsServerSheetSpoken } from './toolsServerSheetSpoken.ts'

test('server sheet speaks validation, busy actions, and recent calls', () => {
  expect(toolsServerSheetSpoken({ problem: '', action: null, recent: null })).toBe('')
  expect(toolsServerSheetSpoken({ problem: 'Give the server a name', action: null, recent: { state: 'shown', count: 2 } })).toBe('Give the server a name.')
  expect(toolsServerSheetSpoken({ problem: 'That name is taken.', action: { kind: 'save', name: 'github' }, recent: null })).toBe('That name is taken.')
  expect(toolsServerSheetSpoken({ problem: '', action: { kind: 'save', name: 'github' }, recent: { state: 'shown', count: 2 } })).toBe('Saving github.')
  expect(toolsServerSheetSpoken({ problem: '', action: { kind: 'add', name: 'linear' }, recent: null })).toBe('Adding linear.')
  expect(toolsServerSheetSpoken({ problem: '', action: { kind: 'remove', name: 'github' }, recent: { state: 'empty' } })).toBe('Removing github.')
  expect(toolsServerSheetSpoken({ problem: '', action: null, recent: { state: 'loading' } })).toBe('Reading recent calls.')
  expect(toolsServerSheetSpoken({ problem: '', action: null, recent: { state: 'empty' } })).toBe('No calls yet.')
  expect(toolsServerSheetSpoken({ problem: '', action: null, recent: { state: 'shown', count: 5 } })).toBe('Recent calls: 5 shown.')
})
