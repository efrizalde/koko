import { describe, expect, test } from 'bun:test'
import { nameIsTruncated } from './projectNameTooltip.ts'

describe('project name tooltip', () => {
  test('only a name wider than its heading is truncated', () => {
    expect(nameIsTruncated(120, 240)).toBe(true)
    expect(nameIsTruncated(240, 120)).toBe(false)
    expect(nameIsTruncated(120, 120)).toBe(false)
    expect(nameIsTruncated(undefined, 240)).toBe(false)
    expect(nameIsTruncated(120, undefined)).toBe(false)
  })
})
