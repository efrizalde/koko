import { describe, expect, test } from 'bun:test'
import { fadeAlpha } from './autoHideScrollbar.ts'
import {
  binaryStatusLabel,
  diffBlobUrl,
  diffRangeFor,
  fitImageBox,
  formatByteDelta,
  formatBytes,
  formatHexRows,
  isImageFilePath,
  parseHex,
} from './binaryDiffInfo.ts'

describe('binaryDiffInfo', () => {
  test('recognizes raster image extensions only', () => {
    expect(isImageFilePath('a/b/shot.png')).toBe(true)
    expect(isImageFilePath('photo.JPEG')).toBe(true)
    expect(isImageFilePath('anim.webp')).toBe(true)
    expect(isImageFilePath('icon.avif')).toBe(true)
    expect(isImageFilePath('cache/{6AF}.db')).toBe(false)
    expect(isImageFilePath('diagram.svg')).toBe(false)
  })

  test('picks member commit range for group diffs', () => {
    const diff = {
      from: 'root-from',
      to: 'root-to',
      repos: [{ repo: 'api', from: 'api-from', to: 'api-to', files: 1, additions: 0, deletions: 0 }],
    }
    expect(diffRangeFor(diff, { repo: 'api' })).toEqual({ from: 'api-from', to: 'api-to' })
    expect(diffRangeFor(diff, { repo: undefined })).toEqual({ from: 'root-from', to: 'root-to' })
    expect(diffRangeFor(null, { repo: undefined })).toBeNull()
  })

  test('builds encoded diff-blob URLs', () => {
    expect(diffBlobUrl('t 1', 'a'.repeat(40), 'dir/{id}.db', { meta: true, repo: 'api' })).toBe(
      `/threads/t%201/diff-blob?rev=${'a'.repeat(40)}&path=dir%2F%7Bid%7D.db&repo=api&meta=true`,
    )
  })

  test('formats byte sizes and deltas', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(24 * 1024)).toBe('24 KB')
    expect(formatBytes(2.5 * 1024 * 1024)).toBe('2.5 MB')
    // Just under the next unit, rounding must not read "1024 KB" or "1024 MB".
    expect(formatBytes(1024 * 1024 - 1)).toBe('1.0 MB')
    expect(formatBytes(1024 * 1024 * 1024 - 1)).toBe('1.0 GB')
    expect(formatBytes(1023 * 1024)).toBe('1023 KB')
    expect(formatByteDelta(1024, 1024)).toEqual({ label: 'same size', sign: 'same' })
    expect(formatByteDelta(1000, 1250)).toEqual({ label: '+250 B (+25%)', sign: 'add' })
    expect(formatByteDelta(1000, 500)).toEqual({ label: '−500 B (−50%)', sign: 'del' })
  })

  test('parses hex and marks differing bytes', () => {
    const before = parseHex('53514c6974650001')
    const after = parseHex('53514c6974650002')
    const rows = formatHexRows(before, after, 8)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.offset).toBe('0000')
    expect(rows[0]!.ascii).toBe('SQLite..')
    expect(rows[0]!.bytes[0]!.changed).toBe(false)
    expect(rows[0]!.bytes[7]!.changed).toBe(true)
    // Damaged hex reads as absent, never as fabricated zero or partial bytes.
    expect(parseHex('zz')).toEqual(new Uint8Array(0))
    expect(parseHex('1z')).toEqual(new Uint8Array(0))
    expect(parseHex('535')).toEqual(new Uint8Array(0))
  })

  test('fits images without upscaling and labels statuses', () => {
    expect(fitImageBox({ width: 1000, height: 500 }, 500, 300)).toEqual({ width: 500, height: 250 })
    expect(fitImageBox({ width: 120, height: 80 }, 500, 300)).toEqual({ width: 120, height: 80 })
    expect(binaryStatusLabel('added')).toBe('Added')
    expect(binaryStatusLabel('deleted')).toBe('Deleted')
    expect(binaryStatusLabel('renamed')).toBe('Renamed')
  })
})

describe('autoHideScrollbar', () => {
  test('eases alpha from peak down to zero', () => {
    expect(fadeAlpha(0.24, 0, 260)).toBe(0.24)
    const mid = fadeAlpha(0.24, 130, 260)
    expect(mid).toBeGreaterThan(0)
    expect(mid).toBeLessThan(0.12)
    expect(fadeAlpha(0.24, 260, 260)).toBe(0)
    expect(fadeAlpha(0.24, 500, 260)).toBe(0)
  })
})
