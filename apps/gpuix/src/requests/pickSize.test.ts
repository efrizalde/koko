import { describe, expect, test } from 'bun:test'
import { formatSize } from './pickSize.ts'

describe('formatSize', () => {
  test('bytes, kilobytes and megabytes read in their unit', () => {
    expect(formatSize(0)).toBe('0 B')
    expect(formatSize(512)).toBe('512 B')
    expect(formatSize(1024)).toBe('1 KB')
    expect(formatSize(12 * 1024)).toBe('12 KB')
    expect(formatSize(1024 * 1024)).toBe('1.0 MB')
    expect(formatSize(1.4 * 1024 * 1024)).toBe('1.4 MB')
  })

  test('a size just under a megabyte reads as 1.0 MB, never 1024 KB', () => {
    expect(formatSize(1024 * 1024 - 1)).toBe('1.0 MB')
    expect(formatSize(1023.5 * 1024)).toBe('1.0 MB')
    expect(formatSize(1023.5 * 1024 - 1)).toBe('1023 KB')
  })

  test('a gigabyte file reads in gigabytes, never thousands of megabytes', () => {
    expect(formatSize(1024 * 1024 * 1024)).toBe('1.0 GB')
    expect(formatSize(2.5 * 1024 * 1024 * 1024)).toBe('2.5 GB')
  })

  test('a size just under a gigabyte reads as 1.0 GB, never 1024.0 MB', () => {
    expect(formatSize(1024 * 1024 * 1024 - 1)).toBe('1.0 GB')
    expect(formatSize(1023.95 * 1024 * 1024)).toBe('1.0 GB')
    expect(formatSize(1023.95 * 1024 * 1024 - 1)).toBe('1023.9 MB')
  })
})
