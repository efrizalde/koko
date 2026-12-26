import { describe, expect, test } from 'bun:test'
import { repositoriesSpoken } from './repositoriesSpoken.ts'

const base = { open: true, busy: false, failed: false, truncated: false, emptyText: 'No other repositories', limitText: 'Scan limit reached' }

describe('repositoriesSpoken', () => {
  test('a closed menu, a failed scan, and no scan yet stay silent', () => {
    expect(repositoriesSpoken({ ...base, open: false, found: 3 })).toBe('')
    expect(repositoriesSpoken({ ...base, failed: true, found: 3 })).toBe('')
    expect(repositoriesSpoken({ ...base, found: null })).toBe('')
  })

  test('scanning speaks finding instead of a stale count', () => {
    expect(repositoriesSpoken({ ...base, busy: true, found: 3 })).toBe('Finding repositories.')
    expect(repositoriesSpoken({ ...base, busy: true, found: null })).toBe('Finding repositories.')
  })

  test('counts singular and plural', () => {
    expect(repositoriesSpoken({ ...base, found: 1 })).toBe('1 repository found.')
    expect(repositoriesSpoken({ ...base, found: 4 })).toBe('4 repositories found.')
  })

  test('no matches speaks the shared empty line', () => {
    expect(repositoriesSpoken({ ...base, found: 0 })).toBe('No other repositories.')
  })

  test('the scan limit is named beside the count and the empty line', () => {
    expect(repositoriesSpoken({ ...base, found: 4, truncated: true })).toBe('4 repositories found. Scan limit reached.')
    expect(repositoriesSpoken({ ...base, found: 0, truncated: true })).toBe('No other repositories. Scan limit reached.')
  })
})
