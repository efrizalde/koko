import { describe, expect, test } from 'bun:test'
import { assembleChunks } from './shareImage.ts'

describe('assembleChunks', () => {
  test('joins renderer chunks in order', () => {
    const parts = new Map([[1, 'bb'], [0, 'aa'], [2, 'cc']])
    expect(assembleChunks(parts, 3)).toBe('aabbcc')
  })

  test('a missing chunk is an error, never a silent hole', () => {
    const parts = new Map([[0, 'aa'], [2, 'cc']])
    expect(() => assembleChunks(parts, 3)).toThrow('incomplete')
  })
})
