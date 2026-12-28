import { describe, expect, test } from 'bun:test'
import { groupBranchSpoken, NO_GROUP_BRANCHES } from './groupBranchSpoken.ts'

describe('groupBranchSpoken', () => {
  test('loading and failure stay silent beside their own spoken lines', () => {
    expect(groupBranchSpoken({ count: null, failed: false })).toBe('')
    expect(groupBranchSpoken({ count: 0, failed: true })).toBe('')
  })

  test('settled counts singular and plural', () => {
    expect(groupBranchSpoken({ count: 1, failed: false })).toBe('1 branch.')
    expect(groupBranchSpoken({ count: 3, failed: false })).toBe('3 branches.')
  })

  test('no branches speaks the visible empty line', () => {
    expect(groupBranchSpoken({ count: 0, failed: false })).toBe(NO_GROUP_BRANCHES)
  })
})
