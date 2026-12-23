import { describe, expect, test } from 'bun:test'
import { assembleChunks, SHARE_CHUNK_SIZE } from './shareImage.ts'

describe('assembleChunks', () => {
  test('a full renderer chunk fits the native web view message limit', () => {
    const message = { kind: 'share-chunk', id: Number.MAX_SAFE_INTEGER, index: 9999, data: 'A'.repeat(SHARE_CHUNK_SIZE) }
    expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThanOrEqual(65536)
  })

  test('joins renderer chunks in order', () => {
    const parts = new Map([[1, 'bb'], [0, 'aa'], [2, 'cc']])
    expect(assembleChunks(parts, 3)).toBe('aabbcc')
  })

  test('a missing chunk is an error, never a silent hole', () => {
    const parts = new Map([[0, 'aa'], [2, 'cc']])
    expect(() => assembleChunks(parts, 3)).toThrow('incomplete')
  })
})
