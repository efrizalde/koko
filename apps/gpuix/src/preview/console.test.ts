import { describe, expect, test } from 'bun:test'
import { appendConsole, CONSOLE_MAX_ENTRIES, consoleText, emptyConsole, filterConsole, type ConsoleEntry } from './console.ts'
import { validateBridgeMessage } from '../../../../packages/koko-client/src/previewTarget.ts'

const entry = (level: ConsoleEntry['level'], message: string, at = ''): ConsoleEntry => ({ level, message, at, receivedAt: 0 })

describe('preview console buffer', () => {
  test('keeps the newest entries and counts what it dropped', () => {
    let buffer = emptyConsole
    for (let i = 0; i < CONSOLE_MAX_ENTRIES + 5; i++) buffer = appendConsole(buffer, entry('log', `line ${i}`))
    expect(buffer.entries).toHaveLength(CONSOLE_MAX_ENTRIES)
    expect(buffer.entries[0]?.message).toBe('line 5')
    expect(buffer.dropped).toBe(5)
  })

  test('filters by level, log covering info and debug', () => {
    const entries = [entry('log', 'a'), entry('info', 'b'), entry('debug', 'c'), entry('warn', 'd'), entry('error', 'e')]
    expect(filterConsole(entries, 'all')).toHaveLength(5)
    expect(filterConsole(entries, 'log').map(e => e.message)).toEqual(['a', 'b', 'c'])
    expect(filterConsole(entries, 'warn').map(e => e.message)).toEqual(['d'])
    expect(filterConsole(entries, 'error').map(e => e.message)).toEqual(['e'])
  })

  test('copy text is plain, bounded lines with level, time, message and source', () => {
    const text = consoleText([entry('error', 'boom', 'app.js:3')], 2)
    expect(text).toContain('2 earlier entries dropped')
    expect(text).toMatch(/\d{2}:\d{2}:\d{2} error boom \(app\.js:3\)/)
  })
})

describe('console bridge messages', () => {
  test('accepts a bounded console entry', () => {
    expect(validateBridgeMessage({ source: 'koko-preview', type: 'console', level: 'error', message: 'boom', at: 'app.js:3' }))
      .toEqual({ source: 'koko-preview', type: 'console', level: 'error', message: 'boom', at: 'app.js:3' })
  })

  test('drops unknown levels and oversized page output', () => {
    expect(validateBridgeMessage({ source: 'koko-preview', type: 'console', level: 'trace', message: 'x', at: '' })).toBeNull()
    expect(validateBridgeMessage({ source: 'koko-preview', type: 'console', level: 'log', message: 'x'.repeat(2001), at: '' })).toBeNull()
    expect(validateBridgeMessage({ source: 'koko-preview', type: 'console', level: 'log', message: 'x', at: 'y'.repeat(513) })).toBeNull()
    expect(validateBridgeMessage({ source: 'other', type: 'console', level: 'log', message: 'x', at: '' })).toBeNull()
  })
})
