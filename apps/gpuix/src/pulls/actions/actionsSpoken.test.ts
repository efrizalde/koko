import { expect, test } from 'bun:test'
import { actionsSpoken } from './actionsSpoken.ts'

const base = { filtered: true, loaded: true, failed: false, branches: 3, more: false, emptyText: 'No matching runs' }

test('a filter speaks its branch count, singular and plural', () => {
  expect(actionsSpoken(base)).toBe('3 branches.')
  expect(actionsSpoken({ ...base, branches: 1 })).toBe('1 branch.')
})

test('a capped list names that more may exist beyond the loaded page', () => {
  expect(actionsSpoken({ ...base, more: true })).toBe('3 branches. More may be available.')
})

test('no matches speaks the visible empty line word for word', () => {
  expect(actionsSpoken({ ...base, branches: 0 })).toBe(base.emptyText)
  expect(actionsSpoken({ ...base, branches: 0, emptyText: 'No matching pipelines' })).toBe('No matching pipelines')
})

test('browsing, loading, and failure stay silent here', () => {
  expect(actionsSpoken({ ...base, filtered: false })).toBe('')
  expect(actionsSpoken({ ...base, loaded: false })).toBe('')
  expect(actionsSpoken({ ...base, failed: true })).toBe('')
})
