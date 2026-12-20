import { expect, test } from 'bun:test'
import { appearanceDescription, appearanceScript, findCountLabel, installPreviewFind, stepZoom, wrapMatch, zoomLabel, zoomScript } from './controls.ts'

test('zoom steps through browser sizes, resets at 100 and stops at both ends', () => {
  expect(stepZoom(100, 1)).toBe(110)
  expect(stepZoom(110, 1)).toBe(125)
  expect(stepZoom(100, -1)).toBe(90)
  expect(stepZoom(500, 1)).toBe(500)
  expect(stepZoom(25, -1)).toBe(25)
  expect(zoomLabel(125)).toBe('125%')
  expect(zoomScript(125)).toContain('"1.25"')
  expect(zoomScript(100)).toContain("zoom=''")
})

test('appearance applies to the page root only and System clears it', () => {
  expect(appearanceScript('dark')).toContain('colorScheme="dark"')
  expect(appearanceScript('light')).toContain('colorScheme="light"')
  expect(appearanceScript('system')).toContain("colorScheme=''")
})

test('appearance rows name the Linux limit and stay plain elsewhere', () => {
  expect(appearanceDescription('linux', 'dark')).toBe('Form controls and scrollbars only')
  expect(appearanceDescription('linux', 'light')).toBe('Form controls and scrollbars only')
  expect(appearanceDescription('linux', 'system')).toBeUndefined()
  expect(appearanceDescription('darwin', 'dark')).toBeUndefined()
  expect(appearanceDescription('win32', 'dark')).toBeUndefined()
})

test('find count reads active over total, with a no-results state', () => {
  expect(findCountLabel('', 0, 0)).toBe('')
  expect(findCountLabel('koko', 0, 0)).toBe('No results')
  expect(findCountLabel('koko', 3, 12)).toBe('3 of 12')
  expect(wrapMatch(12, 12, 1)).toBe(1)
  expect(wrapMatch(1, 12, -1)).toBe(12)
  expect(wrapMatch(0, 0, 1)).toBe(0)
})

/** A page with three matches across two text nodes, plus a script node that must never match. */
function fakePage() {
  const parent = { tagName: 'P', checkVisibility: () => true, scrollIntoView: () => {} }
  const script = { tagName: 'SCRIPT', checkVisibility: () => true, scrollIntoView: () => {} }
  const nodes = [
    { textContent: 'Koko preview, koko again', parentElement: parent },
    { textContent: 'one more KOKO here', parentElement: parent },
    { textContent: 'koko in a script', parentElement: script },
  ]
  const highlights = new Map<string, unknown>()
  const styles = new Map<string, { id: string; textContent: string; remove: () => void }>()
  const g = globalThis as Record<string, unknown>
  g.NodeFilter = { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 }
  g.window = {
    CSS: { highlights },
    Highlight: class { constructor(public ranges: unknown[]) {} },
    getSelection: () => ({ removeAllRanges: () => {}, addRange: () => {} }),
  }
  g.document = {
    body: {},
    documentElement: {},
    head: { append: (style: { id: string }) => styles.set(style.id, style as never) },
    createElement: () => ({ id: '', textContent: '', remove: () => styles.delete('koko-find-style') }),
    getElementById: (id: string) => styles.get(id) ?? null,
    createTreeWalker: (_root: unknown, _what: number, filter: { acceptNode: (node: unknown) => number }) => {
      const accepted = nodes.filter(node => filter.acceptNode(node) === 1)
      let index = 0
      return { nextNode: () => accepted[index++] ?? null }
    },
    createRange: () => ({
      startContainer: null as unknown, start: 0, end: 0,
      setStart(node: unknown, at: number) { this.startContainer = node; this.start = at },
      setEnd(_node: unknown, at: number) { this.end = at },
      cloneRange() { return this },
    }),
  }
  installPreviewFind()
  return { find: (g.window as { __kokoFind: { search: (q: string) => unknown; step: (d: number) => unknown; clear: () => unknown } }).__kokoFind, highlights, styles }
}

test('find counts case-insensitively, wraps, and clear removes every highlight', () => {
  const { find, highlights, styles } = fakePage()
  expect(find.search('koko')).toEqual({ active: 1, total: 3 })
  expect(highlights.has('koko-find')).toBe(true)
  expect(highlights.has('koko-find-active')).toBe(true)
  expect(find.step(1)).toEqual({ active: 2, total: 3 })
  expect(find.step(1)).toEqual({ active: 3, total: 3 })
  expect(find.step(1)).toEqual({ active: 1, total: 3 })
  expect(find.step(-1)).toEqual({ active: 3, total: 3 })
  expect(find.search('missing')).toEqual({ active: 0, total: 0 })
  expect(find.search('koko')).toEqual({ active: 1, total: 3 })
  expect(find.clear()).toEqual({ active: 0, total: 0 })
  expect(highlights.size).toBe(0)
  expect(styles.size).toBe(0)
})
