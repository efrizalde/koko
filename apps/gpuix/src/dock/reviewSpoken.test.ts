import { describe, expect, test } from 'bun:test'
import { NO_LINKED_PULL_REQUEST, reviewSpoken } from './reviewSpoken.ts'

describe('reviewSpoken', () => {
  test('loading and failed loads stay silent beside their own surfaces', () => {
    expect(reviewSpoken(false, false, null)).toBe('')
    expect(reviewSpoken(false, false, { number: 12, title: 'Fix the parser' })).toBe('')
    expect(reviewSpoken(true, true, null)).toBe('')
  })

  test('no linked pull request speaks the shared empty line word for word', () => {
    expect(reviewSpoken(true, false, null)).toBe(NO_LINKED_PULL_REQUEST)
  })

  test('a linked pull request speaks its number and title', () => {
    expect(reviewSpoken(true, false, { number: 12, title: 'Fix the parser' })).toBe('Pull request 12 linked. Fix the parser')
    expect(reviewSpoken(true, false, { number: 12, title: '  ' })).toBe('Pull request 12 linked.')
  })
})
