import { describe, expect, test } from 'bun:test'
import { diffFilesSpoken } from './diffFilesSpoken.ts'

describe('diffFilesSpoken', () => {
  test('browsing and unready states stay silent', () => {
    expect(diffFilesSpoken({ ready: true, shown: 12, total: 12, repository: null, pathFiltering: false })).toBe('')
    expect(diffFilesSpoken({ ready: false, shown: 0, total: 0, repository: 'api', pathFiltering: false })).toBe('')
  })

  test('repository and path filters name the files shown', () => {
    expect(diffFilesSpoken({ ready: true, shown: 3, total: 12, repository: 'api', pathFiltering: false })).toBe('3 of 12 files shown in api.')
    expect(diffFilesSpoken({ ready: true, shown: 2, total: 12, repository: null, pathFiltering: true })).toBe('2 of 12 files shown.')
    expect(diffFilesSpoken({ ready: true, shown: 0, total: 12, repository: 'apps/web', pathFiltering: true })).toBe('0 of 12 files shown in web.')
  })
})
