import { expect, test } from 'bun:test'
import { notesSpoken } from './notesSpoken.ts'

const empty = 'No notes match “rent”. Search looks at titles and text.'

test('browsing the whole gallery stays silent', () => {
  expect(notesSpoken({ narrowed: false, loaded: true, results: 12, query: '', emptyText: empty })).toBe('')
  expect(notesSpoken({ narrowed: false, loaded: true, results: 0, query: '', emptyText: empty })).toBe('')
})

test('loading stays silent, the Working row names it', () => {
  expect(notesSpoken({ narrowed: true, loaded: false, results: 0, query: 'rent', emptyText: empty })).toBe('')
})

test('a query speaks its match count, singular and plural', () => {
  expect(notesSpoken({ narrowed: true, loaded: true, results: 1, query: 'rent', emptyText: empty })).toBe('1 note matches “rent”.')
  expect(notesSpoken({ narrowed: true, loaded: true, results: 3, query: 'rent', emptyText: empty })).toBe('3 notes match “rent”.')
})

test('a filter without a query speaks its count', () => {
  expect(notesSpoken({ narrowed: true, loaded: true, results: 1, query: '', emptyText: empty })).toBe('1 note.')
  expect(notesSpoken({ narrowed: true, loaded: true, results: 9, query: '', emptyText: empty })).toBe('9 notes.')
})

test('no results speaks the visible empty line word for word', () => {
  expect(notesSpoken({ narrowed: true, loaded: true, results: 0, query: 'rent', emptyText: empty })).toBe(empty)
})
