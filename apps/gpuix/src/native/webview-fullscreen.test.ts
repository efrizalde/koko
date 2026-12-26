// #476: a preview page may stay fullscreen only while its tab is laid out in the panel. The guard lives in the
// trusted wrapper (`webDocument`), so it is exercised here by running that wrapper script against a stood-in DOM:
// entering fullscreen off-panel exits at once, entering in the panel stays, and leaving the panel exits.
import { expect, test } from 'bun:test'
import { THEMES } from '../theme.ts'
import { figureTheme } from '../transcript/Visual.tsx'
import { webDocument } from './webview.ts'

function wrapper(kind: 'file' | 'server' | 'visual' = 'server') {
  const html = webDocument('http://localhost:3000/', kind, 'darwin')
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1]
  if (!script) throw Error('wrapper script missing')
  const handlers = new Map<string, () => void>()
  let exits = 0
  const frame = { style: {} as Record<string, string>, src: '', onload: null as null | (() => void), contentWindow: { postMessage() {} }, addEventListener() {} }
  const document = {
    querySelector: () => frame,
    documentElement: { style: {} as Record<string, string> },
    fullscreenElement: null as unknown,
    webkitFullscreenElement: null as unknown,
    exitFullscreen() { exits++; document.fullscreenElement = null; return Promise.resolve() },
    addEventListener: (type: string, handler: () => void) => handlers.set(type, handler),
  }
  const window = { webkit: { messageHandlers: { koko: { postMessage() {} } } }, addEventListener() {} } as Record<string, unknown>
  new Function('window', 'document', 'navigator', script)(window, document, {})
  const enter = () => { document.fullscreenElement = frame; handlers.get('fullscreenchange')?.() }
  return { html, window, document, enter, exits: () => exits, panel: window.kokoPanel as (value: boolean) => void }
}

test('a background tab that enters fullscreen is put straight back, every time', () => {
  const page = wrapper()
  // Never shown: no placement ever arrived, so the wrapper is still off-panel.
  page.enter(); expect(page.exits()).toBe(1); expect(page.document.fullscreenElement).toBeNull()
  page.enter(); expect(page.exits()).toBe(2)
})

test('the tab shown in the panel may go fullscreen, and leaving the panel exits it', () => {
  const page = wrapper()
  page.panel(true)
  page.enter(); expect(page.exits()).toBe(0); expect(page.document.fullscreenElement).not.toBeNull()
  // Hidden, floated as picture-in-picture, or switched away from: leaving the panel ends fullscreen.
  page.panel(false); expect(page.exits()).toBe(1); expect(page.document.fullscreenElement).toBeNull()
  // Back in the panel it may enter again; a repeat off-panel request still exits.
  page.panel(true); page.enter(); expect(page.exits()).toBe(1)
  page.panel(false); expect(page.exits()).toBe(2)
  page.enter(); expect(page.exits()).toBe(3)
})

test('only preview pages carry the fullscreen permission the guard polices', () => {
  expect(wrapper('server').html).toContain('allow="fullscreen" allowfullscreen')
  expect(wrapper('file').html).toContain('allow="fullscreen" allowfullscreen')
  expect(wrapper('visual').html).not.toContain('allowfullscreen')
})

test('visuals keep the surface color for inverted labels while the wrapper stays transparent', () => {
  const visual = wrapper('visual')
  const file = wrapper('file')
  for (const t of [THEMES.dark, THEMES.light]) {
    const theme = figureTheme(t)
    expect(theme.variables['--background']).toBe(t.surface)
    for (const page of [visual, file]) {
      const applyTheme = page.window.kokoTheme as (value: typeof theme) => void
      applyTheme(theme)
    }
    expect(visual.document.documentElement.style.background).toBe('transparent')
    expect(file.document.documentElement.style.background).toBe(t.surface)
  }
})
