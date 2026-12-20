import { describe, expect, test } from 'bun:test'
import { appendConsole, CONSOLE_MAX_ENTRIES, consoleText, emptyConsole, filterConsole, installConsoleObserver, validateConsoleReport, type ConsoleEntry } from './console.ts'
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

describe('server page console reports', () => {
  test('accepts a bounded error report, drops anything else', () => {
    expect(validateConsoleReport({ kind: 'console-error', message: 'boom', at: 'app.js:3' }))
      .toEqual({ message: 'boom', at: 'app.js:3' })
    expect(validateConsoleReport({ kind: 'page-state', message: 'boom', at: '' })).toBeNull()
    expect(validateConsoleReport({ kind: 'console-error', message: '', at: '' })).toBeNull()
    expect(validateConsoleReport({ kind: 'console-error', message: 'x'.repeat(2001), at: '' })).toBeNull()
    expect(validateConsoleReport({ kind: 'console-error', message: 'x', at: 'y'.repeat(513) })).toBeNull()
    expect(validateConsoleReport(null)).toBeNull()
  })

  test('the observer reports uncaught errors, failed resources, and rejections, once per document', () => {
    const posted: unknown[] = [], listeners = new Map<string, (event: never) => void>()
    const g = globalThis as Record<string, unknown>, before = g.window
    const fakeWindow = {
      webkit: { messageHandlers: { kokoFrame: { postMessage: (data: unknown) => posted.push(data) } } },
      addEventListener: (type: string, handler: (event: never) => void) => listeners.set(type, handler),
    }
    g.window = fakeWindow
    try {
      installConsoleObserver()
      installConsoleObserver()
      expect([...listeners.keys()].sort()).toEqual(['error', 'unhandledrejection'])
      const onError = listeners.get('error')! as (event: unknown) => void
      onError({ target: fakeWindow, message: 'boom', filename: 'app.js', lineno: 3 })
      onError({ target: { src: 'http://localhost:5173/missing.png' } })
      const onRejection = listeners.get('unhandledrejection')! as (event: unknown) => void
      onRejection({ reason: new Error('nope') })
      onRejection({ reason: { code: 42 } })
    } finally {
      g.window = before
    }
    expect(posted).toEqual([
      { kind: 'console-error', message: 'boom', at: 'app.js:3' },
      { kind: 'console-error', message: 'Failed to load http://localhost:5173/missing.png', at: 'http://localhost:5173/missing.png' },
      { kind: 'console-error', message: 'Unhandled rejection: Error: nope', at: '' },
      { kind: 'console-error', message: 'Unhandled rejection: {"code":42}', at: '' },
    ])
    for (const report of posted) expect(validateConsoleReport(report)).not.toBeNull()
  })
})
