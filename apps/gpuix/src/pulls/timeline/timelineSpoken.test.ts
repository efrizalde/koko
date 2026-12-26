import { expect, test } from 'bun:test'
import { timelineSpoken } from './timelineSpoken.ts'

const base = { filter: 'comments' as const, loaded: true, failed: false, entries: 3, more: false, emptyText: 'No comments on this pull request.' }

test('a filter speaks its entry count, singular and plural per filter', () => {
  expect(timelineSpoken(base)).toBe('3 comments.')
  expect(timelineSpoken({ ...base, entries: 1 })).toBe('1 comment.')
  expect(timelineSpoken({ ...base, filter: 'reviews', entries: 2 })).toBe('2 reviews.')
  expect(timelineSpoken({ ...base, filter: 'reviews', entries: 1 })).toBe('1 review.')
  expect(timelineSpoken({ ...base, filter: 'commits', entries: 2 })).toBe('2 commit entries.')
  expect(timelineSpoken({ ...base, filter: 'commits', entries: 1 })).toBe('1 commit entry.')
})

test('an incomplete list names that more may exist beyond the loaded pages', () => {
  expect(timelineSpoken({ ...base, more: true })).toBe('3 comments. More may be available.')
})

test('no matches speaks the visible empty line word for word', () => {
  expect(timelineSpoken({ ...base, entries: 0 })).toBe(base.emptyText)
  expect(timelineSpoken({ ...base, entries: 0, more: true, emptyText: 'No comments in what has loaded so far.' })).toBe('No comments in what has loaded so far.')
})

test('browsing All, loading, and a failed first load stay silent here', () => {
  expect(timelineSpoken({ ...base, filter: 'all' })).toBe('')
  expect(timelineSpoken({ ...base, loaded: false })).toBe('')
  expect(timelineSpoken({ ...base, failed: true })).toBe('')
})
