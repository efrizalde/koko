// The Windows clipboard's logic against a fake user32/kernel32 (any OS), the os.ts wiring, and, on Windows only, a real
// round trip through the system clipboard (CI's Windows job runs this file).
import { afterEach, expect, test } from 'bun:test'
import type { Pointer } from 'bun:ffi'
import { MissingToolError, readClipboardText, setWindowsClipboardForTests, writeClipboardText, writeClipboardTextSync, type OsContext } from './os.ts'
import { WinClipboardError, readHtml, readText, windowsClipboard, writeText, type WinClipboardCalls } from './winClipboard.ts'

const win: OsContext = { platform: 'win32', env: { PATH: '' }, home: 'C:\\Users\\ada' }
const mac: OsContext = { platform: 'darwin', env: { PATH: '' }, home: '/Users/ada' }
const UNICODE = 'héllo ✓ 中文 🐣\r\nline two'

/** A clipboard in memory: handles are numbers, blocks are byte arrays, and every call is logged. */
function fakeClipboard(options: { busyFor?: number; refuseSet?: boolean; refuseAlloc?: boolean } = {}) {
  const blocks = new Map<number, Uint8Array>()
  const locks = new Map<number, number>()
  let next = 1, busy = options.busyFor ?? 0, open = false
  let held: number | null = null
  const log: string[] = []
  const calls: WinClipboardCalls = {
    openClipboard: () => { log.push('open'); if (busy > 0) { busy--; return false } open = true; return true },
    closeClipboard: () => { log.push('close'); open = false },
    emptyClipboard: () => { log.push('empty'); if (held !== null) blocks.delete(held); held = null; return open },
    isTextAvailable: () => held !== null,
    getText: () => held as Pointer | null,
    setText: (memory) => { log.push('set'); if (options.refuseSet || !open) return false; held = memory as number; return true },
    alloc: (size) => { log.push(`alloc ${size}`); if (options.refuseAlloc) return null; const handle = next++ * 4096; blocks.set(handle, new Uint8Array(size)); return handle as Pointer },
    free: (memory) => { log.push('free'); blocks.delete(memory as number) },
    lock: (memory) => { locks.set(memory as number, (locks.get(memory as number) ?? 0) + 1); return memory },
    unlock: (memory) => { locks.set(memory as number, (locks.get(memory as number) ?? 1) - 1) },
    size: (memory) => blocks.get(memory as number)?.byteLength ?? 0,
    copyTo: (target, bytes) => { blocks.get(target as number)!.set(bytes) },
    copyFrom: (source, length) => blocks.get(source as number)!.slice(0, length),
    sleep: () => { log.push('sleep') },
  }
  return { calls, log, blocks, locks, isOpen: () => open, held: () => held }
}

afterEach(() => setWindowsClipboardForTests(undefined))

test('write puts UTF-16 text with a closing NUL on the clipboard and leaves it closed and unlocked', () => {
  const fake = fakeClipboard()
  writeText(fake.calls, UNICODE)
  expect(fake.isOpen()).toBe(false)
  expect([...fake.locks.values()].every(count => count === 0)).toBe(true)
  const bytes = fake.blocks.get(fake.held()!)!
  expect(Buffer.from(bytes).toString('utf16le')).toBe(`${UNICODE}\0`)
  expect(fake.log).toEqual(['open', 'empty', `alloc ${bytes.byteLength}`, 'set', 'close'])
  expect(readText(fake.calls)).toBe(UNICODE)
})

test('empty text clears the clipboard without setting data', () => {
  const fake = fakeClipboard()
  writeText(fake.calls, 'old')
  writeText(fake.calls, '')
  expect(fake.held()).toBeNull()
  expect(readText(fake.calls)).toBe('')
})

test('a busy clipboard is retried, and a clipboard that stays busy is an error', () => {
  const brief = fakeClipboard({ busyFor: 3 })
  writeText(brief.calls, 'ok')
  expect(brief.log.filter(entry => entry === 'sleep')).toHaveLength(3)
  expect(readText(brief.calls)).toBe('ok')
  const stuck = fakeClipboard({ busyFor: 100 })
  expect(() => writeText(stuck.calls, 'nope')).toThrow(WinClipboardError)
  expect(stuck.log).not.toContain('empty')
  expect(stuck.log).not.toContain('close')
})

test('memory Windows refuses to take is freed, and the clipboard is closed', () => {
  const fake = fakeClipboard({ refuseSet: true })
  expect(() => writeText(fake.calls, 'text')).toThrow(WinClipboardError)
  expect(fake.blocks.size).toBe(0)
  expect(fake.log.at(-1)).toBe('close')
  const noMemory = fakeClipboard({ refuseAlloc: true })
  expect(() => writeText(noMemory.calls, 'text')).toThrow(WinClipboardError)
  expect(noMemory.isOpen()).toBe(false)
})

test('read stops at the first NUL and returns empty text when the clipboard holds none', () => {
  const fake = fakeClipboard()
  expect(readText(fake.calls)).toBe('')
  writeText(fake.calls, 'abc')
  // A block larger than its text (GlobalSize rounds up): the text ends at its NUL.
  const handle = fake.held()!
  const padded = new Uint8Array(32)
  padded.set(fake.blocks.get(handle)!)
  fake.blocks.set(handle, padded)
  expect(readText(fake.calls)).toBe('abc')
})

test('the HTML flavor reads through its registered format, and absence is null', () => {
  const fake = fakeClipboard()
  const payload = 'Version:0.9\r\n<p>ü link</p>\0'
  fake.blocks.set(8192, new Uint8Array(Buffer.from(payload, 'utf8')))
  const calls: WinClipboardCalls = {
    ...fake.calls,
    registerHtmlFormat: () => 49321,
    isFormatAvailable: (format) => format === 49321,
    getData: () => 8192 as Pointer,
  }
  expect(readHtml(calls)).toBe('Version:0.9\r\n<p>ü link</p>')
  expect(fake.isOpen()).toBe(false)
  expect(readHtml({ ...calls, isFormatAvailable: () => false })).toBeNull()
  expect(readHtml(fake.calls)).toBeNull()
})

test('os.ts copies and pastes through the Win32 clipboard on Windows, with no command run', async () => {
  const fake = fakeClipboard()
  setWindowsClipboardForTests(fake.calls)
  // The fake context's PATH is empty: a PowerShell fallback would reject with MissingToolError.
  await writeClipboardText(UNICODE, win)
  expect(await readClipboardText(win)).toBe(UNICODE)
  writeClipboardTextSync('sync copy', win)
  expect(await readClipboardText(win)).toBe('sync copy')
})

test.skipIf(process.platform === 'win32')('os.ts falls back to the PowerShell commands when the Win32 clipboard is busy or missing', async () => {
  setWindowsClipboardForTests(fakeClipboard({ busyFor: 100 }).calls)
  await expect(writeClipboardText('text', win)).rejects.toBeInstanceOf(MissingToolError)
  setWindowsClipboardForTests(null)
  await expect(readClipboardText(win)).rejects.toBeInstanceOf(MissingToolError)
})

test('macOS never uses the Win32 clipboard', async () => {
  const fake = fakeClipboard()
  setWindowsClipboardForTests(fake.calls)
  await writeClipboardText('mac', mac).catch(() => {})
  expect(fake.log).toEqual([])
  expect(windowsClipboard('darwin')).toBeNull()
  expect(windowsClipboard('linux')).toBeNull()
})

// ---- the real clipboard (Windows CI) ----

test.skipIf(process.platform !== 'win32')('Windows: the real clipboard round-trips Unicode text in process', async () => {
  const calls = windowsClipboard()
  expect(calls).not.toBeNull()
  writeText(calls!, UNICODE)
  expect(readText(calls!)).toBe(UNICODE)
  // Through os.ts: no addon host is registered in a test, so this is the Win32 path, not PowerShell.
  const ctx: OsContext = { platform: 'win32', env: { PATH: '' }, home: process.env.USERPROFILE ?? '' }
  await writeClipboardText('copied by Koko ✓', ctx)
  expect(await readClipboardText(ctx)).toBe('copied by Koko ✓')
  writeClipboardTextSync('', ctx)
  expect(await readClipboardText(ctx)).toBe('')
})
