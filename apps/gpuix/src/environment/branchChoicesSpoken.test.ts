import { describe, expect, test } from 'bun:test'
import { branchChoicesSpoken } from './branchChoicesSpoken.ts'

const base = { loaded: true, failed: false, canCreate: false }

describe('branchChoicesSpoken', () => {
  test('browsing, whitespace, and failure stay silent', () => {
    expect(branchChoicesSpoken({ ...base, query: '', matches: 4 })).toBe('')
    expect(branchChoicesSpoken({ ...base, query: '  ', matches: 4 })).toBe('')
    expect(branchChoicesSpoken({ ...base, query: 'fix', matches: 0, failed: true })).toBe('')
  })

  test('a query typed before branches load speaks loading, not a false empty line', () => {
    expect(branchChoicesSpoken({ ...base, query: 'fix', matches: 0, loaded: false })).toBe('Loading branches.')
  })

  test('counts singular and plural, naming the trimmed query', () => {
    expect(branchChoicesSpoken({ ...base, query: ' fix ', matches: 1 })).toBe('1 branch matches “fix”.')
    expect(branchChoicesSpoken({ ...base, query: 'fix', matches: 3 })).toBe('3 branches match “fix”.')
  })

  test('the create row is named when it is on screen', () => {
    expect(branchChoicesSpoken({ ...base, query: 'new-thing', matches: 0, canCreate: true }))
      .toBe('No branches match “new-thing”. You can create “new-thing”.')
    expect(branchChoicesSpoken({ ...base, query: 'fix', matches: 2, canCreate: true }))
      .toBe('2 branches match “fix”. You can create “fix”.')
  })

  test('no matches without a create row speaks only the empty line', () => {
    expect(branchChoicesSpoken({ ...base, query: '-x', matches: 0 })).toBe('No branches match “-x”.')
  })
})
