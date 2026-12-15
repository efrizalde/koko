import { describe, expect, test } from 'bun:test'
import { CRASH_WINDOW_MS, crashReloadDelay, createDebounced, effectiveMuted, watchableLocalFile, watchedFilePath } from './polish.ts'

describe('hidden page mute', () => {
  test('switching away silences and returning restores unless user-muted', () => {
    expect(effectiveMuted(false, false)).toBe(true)
    expect(effectiveMuted(false, true)).toBe(false)
    expect(effectiveMuted(true, false)).toBe(true)
    expect(effectiveMuted(true, true)).toBe(true)
    expect(effectiveMuted(undefined, true)).toBe(false)
  })
})

describe('bounded crash reload', () => {
  test('a small number of attempts with growing delay, then no more', () => {
    const now = 100_000
    expect(crashReloadDelay([], now)).toBe(1000)
    expect(crashReloadDelay([now - 1000], now)).toBe(2000)
    expect(crashReloadDelay([now - 3000, now - 1000], now)).toBe(4000)
    expect(crashReloadDelay([now - 7000, now - 3000, now - 1000], now)).toBeNull()
  })

  test('attempts outside the window no longer count', () => {
    const now = 10 * CRASH_WINDOW_MS
    const old = [now - CRASH_WINDOW_MS - 1, now - CRASH_WINDOW_MS - 2, now - CRASH_WINDOW_MS - 3]
    expect(crashReloadDelay(old, now)).toBe(1000)
  })
})

describe('local HTML watching', () => {
  test('only local file previews on this machine are watched', () => {
    expect(watchableLocalFile({ kind: 'file' }, true)).toBe(true)
    expect(watchableLocalFile({ kind: 'file' }, false)).toBe(false)
    expect(watchableLocalFile({ kind: 'file', machine: { id: 'm' } }, true)).toBe(false)
    expect(watchableLocalFile({ kind: 'server' }, true)).toBe(false)
    expect(watchableLocalFile(undefined, true)).toBe(false)
  })

  test('the watched file follows bridge navigation inside the root', () => {
    const entry = { address: '/work/site/index.html', target: { kind: 'file', root: '/work/site' } }
    expect(watchedFilePath(entry)).toBe('/work/site/index.html')
    expect(watchedFilePath(entry, 'pages/about.html?mode=1#top')).toBe('/work/site/pages/about.html')
    expect(watchedFilePath(entry, 'my%20page.html')).toBe('/work/site/my page.html')
  })

  test('a bridge path escaping the root is never watched', () => {
    const entry = { address: '/work/site/index.html', target: { kind: 'file', root: '/work/site' } }
    expect(watchedFilePath(entry, '../secret.html')).toBeNull()
    expect(watchedFilePath(entry, 'pages/../../secret.html')).toBeNull()
    expect(watchedFilePath(entry, '%E0%A4%A')).toBeNull()
  })

  test('a save burst coalesces into one reload', async () => {
    let runs = 0
    const debounced = createDebounced(() => { runs++ }, 20)
    debounced.poke(); debounced.poke(); debounced.poke()
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(runs).toBe(1)
    debounced.poke()
    debounced.cancel()
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(runs).toBe(1)
  })
})
