import { describe, expect, test } from 'bun:test'
import { modelPickerSpoken } from './modelPickerSpoken.ts'

const base = {
  query: 'warm',
  favorites: false,
  loading: false,
  count: 3,
  total: 3,
  shown: 3,
  custom: false,
  emptyText: 'No models match “warm”',
}

describe('modelPickerSpoken', () => {
  test('browsing with no query stays silent', () => {
    expect(modelPickerSpoken({ ...base, query: '' })).toBe('')
    expect(modelPickerSpoken({ ...base, query: '  ', loading: true, count: 0, total: 0, shown: 0 })).toBe('')
  })

  test('a query speaks its count, singular and plural', () => {
    expect(modelPickerSpoken({ ...base, count: 1, total: 1, shown: 1 })).toBe('1 model.')
    expect(modelPickerSpoken(base)).toBe('3 models.')
    expect(modelPickerSpoken({ ...base, favorites: true, count: 1, total: 1, shown: 1 })).toBe('1 favorite.')
    expect(modelPickerSpoken({ ...base, favorites: true })).toBe('3 favorites.')
  })

  test('loading under a query speaks loading, not a stale count', () => {
    expect(modelPickerSpoken({ ...base, loading: true, count: 0, total: 0, shown: 0 })).toBe('Loading models.')
  })

  test('the result cap speaks the visible limit line', () => {
    expect(modelPickerSpoken({ ...base, count: 150, total: 220, shown: 150 })).toBe(
      'Showing 150 of 220. Add a word to narrow the list.',
    )
  })

  test('no results speaks the visible empty line word for word', () => {
    expect(modelPickerSpoken({ ...base, count: 0, total: 0, shown: 0 })).toBe(base.emptyText)
    expect(modelPickerSpoken({
      ...base,
      favorites: true,
      count: 0,
      total: 0,
      shown: 0,
      emptyText: 'No favorites match “warm”',
    })).toBe('No favorites match “warm”')
  })

  test('a custom model row is named beside the count', () => {
    expect(modelPickerSpoken({ ...base, count: 0, total: 0, shown: 0, custom: true })).toBe(
      '0 models. Custom model ID available.',
    )
    expect(modelPickerSpoken({ ...base, custom: true })).toBe('3 models. Custom model ID available.')
  })
})
