import { describe, expect, test } from 'bun:test'
import { diffRepoEmptyLabel, diffRepoOptions } from './diffRepoFilter.ts'

describe('diffRepoOptions', () => {
  test('one changed repository and no filter stays hidden', () => {
    expect(diffRepoOptions(['api'], null)).toBeNull()
    expect(diffRepoOptions([], null)).toBeNull()
  })

  test('two changed repositories show both, duplicates dropped', () => {
    expect(diffRepoOptions(['api', 'web', 'api'], null)).toEqual(['api', 'web'])
  })

  test('the chosen repository stays an option after it goes clean', () => {
    expect(diffRepoOptions(['api'], 'web')).toEqual(['api', 'web'])
    expect(diffRepoOptions([], 'web')).toEqual(['web'])
  })
})

describe('diffRepoEmptyLabel', () => {
  test('names the chosen repository when others have changes', () => {
    expect(diffRepoEmptyLabel('apps/web', 3)).toBe('No changes in web. Other repositories have changes.')
    expect(diffRepoEmptyLabel('apps/web/', 3)).toBe('No changes in web. Other repositories have changes.')
    expect(diffRepoEmptyLabel('web', 0)).toBeNull()
    expect(diffRepoEmptyLabel(null, 3)).toBeNull()
  })
})
