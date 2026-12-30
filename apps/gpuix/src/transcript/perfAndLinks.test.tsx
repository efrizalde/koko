import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { getPaneState, getState, PaneProvider, set } from '../state.ts'
import { emptyThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import { ThemeProvider } from '../ui.tsx'
import { BoundedMarkdown, FencedMarkdown, splitImages } from './markdown.tsx'
import { getNotes, setNotes } from '../notes/store.ts'
import { hasWindowSelection, noteWindowSelectionChange } from './quoteSelection.ts'
import { isAnimatedWebpBytes, localImageMediaType } from './imageFiles.ts'
import { activateInlineVideo, audioFailure, deactivateInlineVideo, getActiveInlineVideo, videoFallbackReason } from './ThreadVideo.tsx'
import { audioFallbackReason, audioOpenLabel } from './ThreadAudio.tsx'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

test('getPaneState reuses snapshot reference when state and pane are unchanged', () => {
  const prevStatus = getState().status
  try {
    const a = getPaneState('main')
    const b = getPaneState('main')
    expect(a).toBe(b)

    const missingA = getPaneState('nonexistent-pane')
    const missingB = getPaneState('nonexistent-pane')
    expect(missingA).toBe(missingB)

    set({ status: prevStatus === 'open' ? 'closed' : 'open' })
    const c = getPaneState('main')
    expect(c).not.toBe(a)
    expect(getPaneState('main')).toBe(c)
  } finally {
    set({ status: prevStatus })
  }
})

test('BoundedMarkdown registers linkClick listeners while streaming is active', () => {
  const types = new Map<number, string>()
  const listeners = new Map<number, Set<string>>()
  const renderer = {
    applyBatch(json: string) {
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, unknown, unknown][]) {
        if (op === 'createElement') {
          types.set(id, String(a))
          listeners.set(id, new Set())
        } else if (op === 'setEventListener') {
          const setForId = listeners.get(id)
          if (setForId) {
            if (b) setForId.add(String(a))
            else setForId.delete(String(a))
          }
        }
      }
      return []
    },
    setWindowKeyEvents() {},
    setWindowSelectionChange() {},
  }
  const root = createRoot(renderer)
  const snapshot = { ...getState(), selectedId: 'stream-link-test', open: emptyThreadState() }
  const stream = { caret: true, caretColor: '#ffffff', caretVisible: true, born: [Date.now()], fadeMs: 350 }
  try {
    flushSync(() => {
      root.render(
        <ThemeProvider>
          <PaneProvider id="main" snapshot={snapshot}>
            <BoundedMarkdown text={'Check [docs](https://example.com/docs) while still writing'} stream={stream} />
          </PaneProvider>
        </ThemeProvider>,
      )
    })
    const markdownIds = [...types.entries()].filter(([, type]) => type === 'markdown').map(([id]) => id)
    expect(markdownIds.length).toBeGreaterThan(0)
    expect(markdownIds.every(id => listeners.get(id)?.has('linkClick'))).toBe(true)
  } finally {
    flushSync(() => root.unmount())
  }
})

test('hasWindowSelection tracks window selection events', () => {
  const prev = hasWindowSelection()
  try {
    noteWindowSelectionChange(true)
    expect(hasWindowSelection()).toBe(true)
    noteWindowSelectionChange(false)
    expect(hasWindowSelection()).toBe(false)
  } finally {
    noteWindowSelectionChange(prev)
  }
})

test('localImageMediaType and isAnimatedWebpBytes handle webp/avif and VP8X animation bit', () => {
  expect(localImageMediaType('clip.webp')).toBe('image/webp')
  expect(localImageMediaType('hero.avif')).toBe('image/avif')
  expect(localImageMediaType('anim.gif')).toBe('image/gif')
  // Minimal RIFF....WEBPVP8X header with animation bit (0x02) at byte 20
  const animWebp = new Uint8Array(24)
  animWebp.set(Buffer.from('RIFF\0\0\0\0WEBPVP8X'))
  animWebp[20] = 0x02
  expect(isAnimatedWebpBytes(animWebp)).toBe(true)
  animWebp[20] = 0x00
  expect(isAnimatedWebpBytes(animWebp)).toBe(false)
})

test('inline video store enforces a single active player at a time', () => {
  try {
    activateInlineVideo('slot-a')
    expect(getActiveInlineVideo()).toBe('slot-a')
    activateInlineVideo('slot-b')
    expect(getActiveInlineVideo()).toBe('slot-b')
    deactivateInlineVideo('slot-a')
    expect(getActiveInlineVideo()).toBe('slot-b')
    deactivateInlineVideo('slot-b')
    expect(getActiveInlineVideo()).toBeNull()
  } finally {
    deactivateInlineVideo()
  }
})

test('video fallback reasons name why a clip cannot play inline (#417)', () => {
  expect(videoFallbackReason('local', { platform: 'darwin', webAvailable: true, localFiles: true })).toBe('')
  expect(videoFallbackReason('local', { platform: 'linux', webAvailable: true, localFiles: true })).toBe('Opens in system player')
  expect(videoFallbackReason('local', { platform: 'darwin', webAvailable: false, localFiles: true })).toBe('Opens in system player')
  expect(videoFallbackReason('local', { platform: 'darwin', webAvailable: true, localFiles: false })).toBe('Downloads from that machine to play')
  expect(videoFallbackReason('local', { platform: 'darwin', webAvailable: true, localFiles: true, legacy: true })).toBe('Update Koko on that machine to play here')
  expect(videoFallbackReason('remote', { platform: 'darwin', webAvailable: true })).toBe('')
  expect(videoFallbackReason('remote', { platform: 'linux', webAvailable: true })).toBe('Opens in browser')
})

test('audio fallback and failure wording are honest about where a clip plays (#174)', () => {
  // A file on another machine still plays inline: it streams from that machine, so there is no download line.
  expect(audioFallbackReason('local', { platform: 'darwin', webAvailable: true })).toBe('')
  expect(audioFallbackReason('local', { platform: 'linux', webAvailable: true })).toBe('Opens in system player')
  expect(audioFallbackReason('remote', { platform: 'linux', webAvailable: true })).toBe('Opens in browser')
  expect(audioFallbackReason('local', { platform: 'darwin', webAvailable: true, legacy: true })).toBe('Update Koko on that machine to play here')
  // The main control opens externally in the fallback, so its name says so instead of Play.
  expect(audioOpenLabel('local', 'Standup summary')).toBe('Open Standup summary in system player')
  expect(audioOpenLabel('remote', 'Voice note')).toBe('Open Voice note in browser')
  const problem = (kind: string) => Object.assign(new Error(kind), { data: { problem: { kind } } })
  expect(audioFailure(problem('not_found'))).toEqual({ reason: 'Audio not found. Retry once the agent has saved it.', retryable: true })
  expect(audioFailure(problem('invalid_input'))?.retryable).toBe(false)
  expect(audioFailure(problem('invalid_input'))?.reason).toContain('cannot play this audio here')
})

test('splitImages extracts standalone <video> tags and video links outside fences', () => {
  const input = 'Intro\n\n<video src="https://example.com/a.mp4" poster="https://example.com/p.jpg"></video>\n\n[clip](out/clip.m4v)\n\n```\n<video src="ignored.mp4"></video>\n```'
  const out = splitImages(input)
  expect(out.filter(s => s.kind === 'image')).toEqual([
    { kind: 'image', source: 'https://example.com/a.mp4', alt: 'Video', isVideo: true, poster: 'https://example.com/p.jpg' },
    { kind: 'image', source: 'out/clip.m4v', alt: 'clip', isVideo: true, link: '[clip](out/clip.m4v)' },
  ])
})

test('FencedMarkdown renders accessible details disclosures and keyboard Enter/Space expands nested content', async () => {
  const { dispatchEvent } = await import('@gpuix/react') as { dispatchEvent?: (id: number, event: string, payload: unknown) => void }
  const propsById = new Map<number, Record<string, unknown>>()
  const handlers = new Map<number, Set<string>>()
  const children = new Map<number, number[]>()
  const drop = (id: number) => {
    propsById.delete(id)
    handlers.delete(id)
    for (const child of children.get(id) ?? []) drop(child)
    children.delete(id)
  }
  const renderer = {
    applyBatch(json: string) {
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, unknown, unknown][]) {
        if (op === 'createElement') {
          propsById.set(id, { type: a })
          handlers.set(id, new Set())
          children.set(id, [])
        } else if (op === 'setCustomProp' || op === 'setProp') {
          const entry = propsById.get(id)
          if (entry) entry[String(a)] = b
        } else if (op === 'appendChild' || op === 'insertBefore') {
          children.get(id)?.push(a as number)
        } else if (op === 'removeChild') {
          drop(a as number)
        } else if (op === 'destroyElement' || op === 'removeElement') {
          drop(id)
        } else if (op === 'setEventListener') {
          const setForId = handlers.get(id)
          if (setForId) {
            if (b) setForId.add(String(a))
            else setForId.delete(String(a))
          }
        }
      }
      return []
    },
    setWindowKeyEvents() {},
    setWindowSelectionChange() {},
    registerFont() {},
    getWindowSize: () => ({ width: 1200, height: 800 }),
    addLayoutObserver() { return 1 },
    removeLayoutObserver() {},
  }
  const root = createRoot(renderer)
  const snapshot = { ...getState(), selectedId: 'details-test', open: emptyThreadState() }
  const md = '<details>\n<summary>Inspect payload</summary>\n\n```suggestion:-0+0\nconst fixed = 1\n```\n\n</details>'
  try {
    flushSync(() => {
      root.render(
        <ThemeProvider>
          <PaneProvider id="main" snapshot={snapshot}>
            <FencedMarkdown source={md} />
          </PaneProvider>
        </ThemeProvider>,
      )
    })
    const toggleEntry = [...propsById.entries()].find(([, p]) => p.testId === 'details-toggle')
    expect(toggleEntry).toBeDefined()
    const [toggleId, toggleProps] = toggleEntry!
    expect(toggleProps.role).toBe('button')
    expect(toggleProps.tabIndex).toBe(0)
    expect(toggleProps['aria-expanded']).toBe(false)
    expect(toggleProps['aria-label']).toBe('Inspect payload')
    expect([...propsById.values()].some(p => p.testId === 'suggestion-block')).toBe(false)
    const listenerNames = handlers.get(toggleId)
    expect(listenerNames?.has('click')).toBe(true)
    expect(listenerNames?.has('keyDown')).toBe(true)
    if (typeof dispatchEvent === 'function') {
      flushSync(() => dispatchEvent(toggleId, 'keyDown', { key: 'enter' }))
      expect(propsById.get(toggleId)?.['aria-expanded']).toBe(true)
      expect([...propsById.values()].some(p => p.testId === 'suggestion-block')).toBe(true)
    }
  } finally {
    flushSync(() => root.unmount())
  }
})

test('FencedMarkdown wiki opt-in resolves known targets in file previews only (#55)', () => {
  const sources: string[] = []
  const renderer = {
    applyBatch(json: string) {
      for (const [op, , a, b] of JSON.parse(json) as [string, number, unknown, unknown][]) {
        if ((op === 'setCustomProp' || op === 'setProp') && a === 'source' && typeof b === 'string') sources.push(b)
      }
      return []
    },
    setWindowKeyEvents() {},
    setWindowSelectionChange() {},
    registerFont() {},
    getWindowSize: () => ({ width: 1200, height: 800 }),
    addLayoutObserver() { return 1 },
  }
  const root = createRoot(renderer)
  const snapshot = { ...getState(), selectedId: 'wiki-preview-test', open: emptyThreadState() }
  const prevNotes = getNotes().notes
  setNotes({ notes: [{ id: 'note-1', scope: 'global', title: 'Release Notes', preview: '', checklist: { done: 0, total: 0 }, pinned: false, revision: 1, created_at: '', updated_at: '' } as never] })
  const md = 'See [[Release Notes]] and [[Missing]] and `[[Release Notes]]`'
  try {
    flushSync(() => {
      root.render(
        <ThemeProvider>
          <PaneProvider id="main" snapshot={snapshot}>
            <FencedMarkdown wiki source={md} />
            <FencedMarkdown source={md} />
          </PaneProvider>
        </ThemeProvider>,
      )
    })
    // The preview resolves the known note; unknown and code-span targets stay literal.
    expect(sources.some(source => source.includes('[Release Notes](<koko://note/note-1>)') && source.includes('[[Missing]]') && source.includes('`[[Release Notes]]`'))).toBe(true)
    // Without the opt-in (PR bodies, release notes) the text is untouched.
    expect(sources.some(source => source === md)).toBe(true)
  } finally {
    flushSync(() => root.unmount())
    setNotes({ notes: prevNotes })
  }
})
