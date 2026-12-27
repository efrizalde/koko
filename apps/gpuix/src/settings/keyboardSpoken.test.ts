import { expect, test } from 'bun:test'
import { keyboardSpoken } from './keyboardSpoken.ts'

const base = { query: '', commands: 20, builtins: 30, finding: false, foundChord: null, ownerLabels: [], builtinLabels: [], findNote: null }

test('browsing with no query stays silent', () => {
  expect(keyboardSpoken(base)).toBe('')
  expect(keyboardSpoken({ ...base, query: '  ' })).toBe('')
})

test('a query speaks the match count by section', () => {
  expect(keyboardSpoken({ ...base, query: 'find', commands: 1, builtins: 0 })).toBe('1 shortcut matches: 1 bindable, 0 built-in.')
  expect(keyboardSpoken({ ...base, query: 'tab', commands: 2, builtins: 3 })).toBe('5 shortcuts match: 2 bindable, 3 built-in.')
})

test('a query matching nothing speaks the visible empty line', () => {
  expect(keyboardSpoken({ ...base, query: 'zzz', commands: 0, builtins: 0 })).toBe('No shortcuts match “zzz”.')
})

test('press-to-find speaks listening, owners, and unassigned', () => {
  expect(keyboardSpoken({ ...base, finding: true })).toBe('Press a chord to see what it does. Escape stops; nothing is changed.')
  expect(keyboardSpoken({ ...base, finding: true, foundChord: 'Ctrl F', ownerLabels: ['Find in thread'] }))
    .toBe('Ctrl F runs Find in thread. Press another chord, or Escape to stop.')
  expect(keyboardSpoken({ ...base, finding: true, foundChord: 'Ctrl W', builtinLabels: ['Close tab'] }))
    .toBe('Ctrl W runs built-in Close tab. Press another chord, or Escape to stop.')
  expect(keyboardSpoken({ ...base, finding: true, foundChord: 'Ctrl Alt Q' }))
    .toBe('Ctrl Alt Q is unassigned. No command or built-in shortcut uses this chord, so it is free to record.')
})

test('a capture failure speaks its note', () => {
  const note = 'That chord cannot be captured here; the system or shell keeps it. Try another, or press Escape.'
  expect(keyboardSpoken({ ...base, finding: true, findNote: note })).toBe(note)
})
