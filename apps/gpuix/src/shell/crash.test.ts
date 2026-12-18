import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { appLogTail, crashFilePath, crashText, offerCrashReport, recordCrash, takeCrash } from './crash.ts'

function scratch() {
  const dir = mkdtempSync(path.join(tmpdir(), 'koko-crash-'))
  return { dir, file: crashFilePath(dir), done: () => rmSync(dir, { recursive: true, force: true }) }
}

describe('crash file', () => {
  test('an update consumes the previous build’s record without opening a dialog', async () => {
    const { dir, file, done } = scratch()
    try {
      expect(recordCrash(Error('old error'), { file, version: 'previous-build' })).toBe(true)
      expect(await offerCrashReport(dir)).toBe(false)
      expect(existsSync(file)).toBe(false)
    } finally { done() }
  })

  test('a main-thread crash is written once and offered once', () => {
    const { file, done } = scratch()
    try {
      const error = new Error('the window fell over')
      expect(recordCrash(error, { file, version: '0.2.3', os: 'Linux 6.8.0', arch: 'x64' })).toBe(true)
      const record = takeCrash(file)
      expect(record?.message).toBe('the window fell over')
      expect(record?.version).toBe('0.2.3')
      expect(crashText(record!)).toContain('Linux 6.8.0 x64')
      expect(crashText(record!)).toContain('the window fell over')
      // Consumed at startup: dismissing, quitting, or crashing again never re-offers the same crash.
      expect(existsSync(file)).toBe(false)
      expect(takeCrash(file)).toBeNull()
      // A fresh crash is offered again.
      expect(recordCrash(new Error('again'), { file })).toBe(true)
      expect(takeCrash(file)?.message).toBe('again')
    } finally { done() }
  })

  test('a worker-thread failure writes nothing and does not consume the slot', () => {
    const { file, done } = scratch()
    try {
      expect(recordCrash(new Error('worker only'), { file, mainThread: false })).toBe(false)
      expect(existsSync(file)).toBe(false)
      expect(recordCrash(new Error('real crash'), { file })).toBe(true)
      expect(recordCrash(new Error('worker only'), { file, mainThread: false })).toBe(false)
      expect(takeCrash(file)?.message).toBe('real crash')
    } finally { done() }
  })

  test('an unreadable crash file is consumed and offers nothing', () => {
    const { dir, file, done } = scratch()
    try {
      writeFileSync(path.join(dir, 'gpuix-crash.json'), 'not json')
      expect(takeCrash(file)).toBeNull()
      expect(existsSync(file)).toBe(false)
      expect(takeCrash(file)).toBeNull()
    } finally { done() }
  })

  test('the app log tail is the newest lines, with the daemon log as fallback', () => {
    const { dir, done } = scratch()
    try {
      expect(appLogTail(dir)).toBe('')
      writeFileSync(path.join(dir, 'daemon.log'), 'daemon line\n')
      expect(appLogTail(dir)).toBe('daemon line')
      const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n')
      writeFileSync(path.join(dir, 'gpuix-errors.log'), lines)
      const tail = appLogTail(dir, 64)
      expect(tail).toContain('line 99')
      expect(tail).not.toContain('line 0\n')
      expect(tail.length).toBeLessThanOrEqual(64)
    } finally { done() }
  })
})
