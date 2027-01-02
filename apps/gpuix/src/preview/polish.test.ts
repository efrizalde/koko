import { describe, expect, test } from 'bun:test'
import { CRASH_WINDOW_MS, FAVICON_MAX_LENGTH, PAGE_STATE_MAX_TITLE, crashReloadDelay, createDebounced, effectiveMuted, historyStep, installPageStateObserver, swipeStep, validateFavicon, validatePageState, validateSwipe, watchableLocalFile, watchedFilePath } from './polish.ts'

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

describe('page title and audible state', () => {
  test('a bounded report is accepted, anything else is dropped', () => {
    expect(validatePageState({ kind: 'page-state', title: 'Docs', audible: true })).toEqual({ title: 'Docs', audible: true })
    expect(validatePageState({ kind: 'page-state', title: '', audible: false })).toEqual({ title: '', audible: false })
    expect(validatePageState({ kind: 'pick', title: 'Docs', audible: true })).toBeNull()
    expect(validatePageState({ kind: 'page-state', title: 'x'.repeat(PAGE_STATE_MAX_TITLE + 1), audible: true })).toBeNull()
    expect(validatePageState({ kind: 'page-state', title: 'Docs', audible: 'yes' })).toBeNull()
    expect(validatePageState(null)).toBeNull()
    expect(validatePageState('page-state')).toBeNull()
  })

  test('the observer reports once per change and again when reinstalled', async () => {
    const posted: unknown[] = [], listeners = new Map<string, () => void>()
    const media = { paused: false, ended: false, muted: false, volume: 0.5, playbackRate: 1 }
    const g = globalThis as Record<string, unknown>
    const saved = { window: g.window, document: g.document, MutationObserver: g.MutationObserver }
    g.window = { webkit: { messageHandlers: { kokoFrame: { postMessage: (data: unknown) => posted.push(data) } } } }
    g.document = {
      title: 'Player',
      documentElement: {},
      querySelectorAll: () => [media],
      addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
    }
    g.MutationObserver = class { observe() {} }
    try {
      installPageStateObserver()
      expect(posted).toEqual([{ kind: 'page-state', title: 'Player', audible: true }])
      // No change, no second report, even across a reinstall.
      installPageStateObserver()
      expect(posted.length).toBe(1)
      // Pausing reports silent after the coalesce window.
      media.paused = true
      listeners.get('pause')!()
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(posted[1]).toEqual({ kind: 'page-state', title: 'Player', audible: false })
      // A muted or zero-volume element is not audible.
      media.paused = false; media.muted = true
      listeners.get('volumechange')!()
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(posted.length).toBe(2)
      // Playing at rate zero makes no sound; restoring the rate does.
      media.muted = false; media.playbackRate = 0
      listeners.get('ratechange')!()
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(posted.length).toBe(2)
      media.playbackRate = 1
      listeners.get('ratechange')!()
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(posted[2]).toEqual({ kind: 'page-state', title: 'Player', audible: true })
    } finally {
      Object.assign(g, saved)
    }
  })

  test('media inside an open shadow root counts, and nested removal reports', async () => {
    const posted: unknown[] = []
    const media = { paused: false, ended: false, muted: false, volume: 0.5, playbackRate: 1 }
    const host = { tagName: 'X-PLAYER', shadowRoot: { querySelectorAll: () => [media] } }
    let mutate: ((records: unknown[]) => void) | undefined, inPage = true
    const g = globalThis as Record<string, unknown>
    const saved = { window: g.window, document: g.document, MutationObserver: g.MutationObserver }
    g.window = { webkit: { messageHandlers: { kokoFrame: { postMessage: (data: unknown) => posted.push(data) } } } }
    g.document = {
      title: 'Player',
      documentElement: {},
      querySelectorAll: (selector: string) => selector === '*' ? (inPage ? [host] : []) : [],
      addEventListener: () => {},
    }
    g.MutationObserver = class { constructor(fn: (records: unknown[]) => void) { mutate = fn } observe() {} }
    try {
      installPageStateObserver()
      expect(posted).toEqual([{ kind: 'page-state', title: 'Player', audible: true }])
      // The host leaves nested inside a container: no media event fires,
      // so the mutation alone must report the page silent.
      inPage = false
      mutate!([{ target: { tagName: 'DIV' }, addedNodes: [], removedNodes: [{ tagName: 'DIV', querySelector: () => null, querySelectorAll: () => [], shadowRoot: undefined }] }])
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(posted.length).toBe(1)
      mutate!([{ target: { tagName: 'DIV' }, addedNodes: [], removedNodes: [{ tagName: 'DIV', querySelector: () => null, querySelectorAll: () => [host] }] }])
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(posted[1]).toEqual({ kind: 'page-state', title: 'Player', audible: false })
    } finally {
      Object.assign(g, saved)
    }
  })
})

describe('site icon', () => {
  test('a bounded image data URL from the daemon is shown', () => {
    expect(validateFavicon('data:image/png;base64,iVBORw0KGgo=')).toBe('data:image/png;base64,iVBORw0KGgo=')
    expect(validateFavicon('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).toBe('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')
    expect(validateFavicon('data:image/x-icon;base64,AAABAA==')).toBe('data:image/x-icon;base64,AAABAA==')
  })

  test('anything else drops to the globe', () => {
    expect(validateFavicon(undefined)).toBeUndefined()
    expect(validateFavicon('https://example.com/favicon.png')).toBeUndefined()
    expect(validateFavicon('data:text/html;base64,PHNjcmlwdD4=')).toBeUndefined()
    expect(validateFavicon('data:image/png;base64,not base64!')).toBeUndefined()
    expect(validateFavicon(`data:image/png;base64,${'A'.repeat(FAVICON_MAX_LENGTH)}`)).toBeUndefined()
  })
})

describe('swipe navigation', () => {
  const server = { kind: 'server', index: 1, count: 3 }
  const file = { kind: 'file', bridgeBack: 2, bridgeForward: 0, index: 1, count: 3 }

  test('a step lands on the bridge inside a file page, else the neighbouring entry', () => {
    expect(historyStep(file, -1)).toBe('bridge')
    expect(historyStep(file, 1)).toBe('entries')
    expect(historyStep(server, -1)).toBe('entries')
    expect(historyStep({ kind: 'server', index: 0, count: 3 }, -1)).toBeNull()
    expect(historyStep({ kind: 'server', index: 2, count: 3 }, 1)).toBeNull()
    expect(historyStep({ index: -1, count: 0 }, -1)).toBeNull()
  })

  test('a swipe across an interactive file page stays with the page, an edge swipe navigates', () => {
    expect(swipeStep(file, -1, 'page')).toBeNull()
    expect(swipeStep(file, -1, 'edge')).toBe('bridge')
    expect(swipeStep(file, 1, 'edge')).toBe('entries')
  })

  test('a server page swipes from anywhere, and stops at the ends', () => {
    expect(swipeStep(server, -1, 'page')).toBe('entries')
    expect(swipeStep(server, 1, 'page')).toBe('entries')
    expect(swipeStep({ kind: 'server', index: 0, count: 1 }, -1, 'edge')).toBeNull()
  })

  test('a swipe report is a plain direction and a known origin, or dropped', () => {
    expect(validateSwipe({ direction: -1, origin: 'edge' })).toEqual({ direction: -1, origin: 'edge' })
    expect(validateSwipe({ direction: 1, origin: 'page' })).toEqual({ direction: 1, origin: 'page' })
    expect(validateSwipe({ direction: 0, origin: 'edge' })).toBeNull()
    expect(validateSwipe({ direction: -1, origin: 'middle' })).toBeNull()
    expect(validateSwipe(undefined)).toBeNull()
  })
})
