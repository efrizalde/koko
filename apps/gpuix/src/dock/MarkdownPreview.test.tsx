// The Markdown file preview as native list rows: a long document is many rows (the list lays
// out only those near the viewport), a task toggled in a later row rewrites its own line, and
// an outline entry jumps to its heading's row.
import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'

const { MarkdownPreview } = await import('./MarkdownPreview.tsx')
const { ThemeProvider } = await import('../ui.tsx')
const { armedPreviewCopy } = await import('./previewCopy.ts')
const { onWindowKeyDown } = await import('../nav/keys.ts')
const { setKeyPlatform } = await import('../platform/keys.ts')
const { hasWindowSelection, noteWindowSelectionChange } = await import('../transcript/quoteSelection.ts')
const { getNav, setNav } = await import('../nav/store.ts')

const filler = (word: string, count = 40) => Array.from({ length: count }, (_, i) => `${word} paragraph ${i}.\n`).join('\n')
type Harness = ReturnType<typeof harness>
/** The list row holding an element: its direct child of the list that has it as a descendant. */
const rowOf = (h: Harness, list: number, id: number) => h.children(list).findIndex(function holds(node: number): boolean {
  return node === id || h.children(node).some(holds)
})
const SOURCE = `# First\n\n${filler('Intro')}\n- [ ] early task\n\n${filler('Middle')}\n- [ ] late task\n\n## Second\n\n- [x] done task\n\n# Third\n\nend\n`

test('a long document is many list rows, and a task in a later row toggles its own line', () => {
  const changes: string[] = []
  const h = harness()
  try {
    h.render(<ThemeProvider><MarkdownPreview source={SOURCE} file="notes.md" editable onChange={(next) => changes.push(next)} /></ThemeProvider>)
    const list = h.find('dock-file-content')!
    // The rows are the list's direct children: the long first section in pieces, then one row
    // per later section, not one column holding the file.
    expect(h.children(list).length).toBeGreaterThan(3)
    const late = h.find('md-task-1')!
    const early = rowOf(h, list, h.find('md-task-0')!)
    expect(early).toBeGreaterThanOrEqual(0)
    expect(rowOf(h, list, late)).toBeGreaterThan(early)
    expect(rowOf(h, list, h.find('md-task-2')!)).toBeGreaterThan(rowOf(h, list, late))
    expect(h.props(late)['aria-label']).toBe('late task')
    h.fire(late, { eventType: 'click' })
    expect(changes).toHaveLength(1)
    expect(changes[0]).toContain('- [x] late task')
    expect(changes[0]).toContain('- [ ] early task')
    expect(changes[0]).toContain('- [x] done task')
  } finally { h.close() }
})

test('an outline entry jumps to its heading row through the native list', () => {
  const jumps: [number, number][] = []
  const h = harness()
  h.renderer.scrollToItem = (id: number, index: number) => { jumps.push([id, index]) }
  try {
    h.render(<ThemeProvider><MarkdownPreview source={SOURCE} file="notes.md" editable onChange={() => {}} /></ThemeProvider>)
    const list = h.find('dock-file-content')!
    h.fire(h.find('md-outline-entry-1')!, { eventType: 'keyDown', key: 'enter' })
    expect(jumps).toHaveLength(1)
    expect(jumps[0]![0]).toBe(list)
    expect(jumps[0]![1]).toBeGreaterThan(2)
    expect(rowOf(h, list, h.find('md-task-2')!)).toBe(jumps[0]![1])
    // The jumped-to entry is marked current at once (the harness records no boolean aria props; the fill shows it).
    const fill = (id: string) => h.style(h.find(id)!).backgroundColor
    expect(fill('md-outline-entry-1')).not.toBe(fill('md-outline-entry-0'))
    h.fire(h.find('md-outline-entry-0')!, { eventType: 'keyDown', key: 'enter' })
    expect(jumps[1]![1]).toBe(0)
    expect(fill('md-outline-entry-0')).not.toBe(fill('md-outline-entry-1'))
  } finally { h.close() }
})

test('the outline is one tab stop, arrows move focus, and a folded entry counts hidden headings', () => {
  const focused: number[] = []
  const h = harness()
  h.renderer.focusElement = ((id: number) => { focused.push(id) }) as () => void
  h.renderer.scrollToItem = (_id: number, _index: number) => {}
  const source = '# Alpha\n\n## Beta\n\n### Gamma\n\n## Delta\n\n# Epsilon\n'
  try {
    h.render(<ThemeProvider><MarkdownPreview source={source} file="notes.md" /></ThemeProvider>)
    const tab = (index: number) => h.props(h.find(`md-outline-entry-${index}`)!).tabIndex
    const tabs = () => [0, 1, 2, 3, 4].map(tab)
    // One tab stop, on the first entry until a heading is current.
    expect(tabs()).toEqual([0, -1, -1, -1, -1])
    h.fire(h.find('md-outline-entry-0')!, { eventType: 'focus' })
    h.fire(h.find('md-outline-entry-0')!, { eventType: 'keyDown', key: 'down' })
    expect(focused.at(-1)).toBe(h.find('md-outline-entry-1'))
    expect(tabs()).toEqual([-1, 0, -1, -1, -1])
    h.fire(h.find('md-outline-entry-1')!, { eventType: 'keyDown', key: 'end' })
    expect(focused.at(-1)).toBe(h.find('md-outline-entry-4'))
    // Down stops at the last entry instead of wrapping.
    const moves = focused.length
    h.fire(h.find('md-outline-entry-4')!, { eventType: 'keyDown', key: 'down' })
    expect(focused).toHaveLength(moves)
    h.fire(h.find('md-outline-entry-4')!, { eventType: 'keyDown', key: 'home' })
    expect(focused.at(-1)).toBe(h.find('md-outline-entry-0'))
    // Left folds Alpha: Beta, Gamma and Delta hide, and the count says so.
    h.fire(h.find('md-outline-entry-0')!, { eventType: 'keyDown', key: 'left' })
    expect(h.find('md-outline-entry-1')).toBeUndefined()
    expect(h.props(h.find('md-outline-entry-0')!)['aria-label']).toContain('3 hidden headings')
    expect(h.textOf(h.find('md-outline-entry-0')!)).toContain('3')
    // Arrows now travel the visible entries only.
    h.fire(h.find('md-outline-entry-0')!, { eventType: 'keyDown', key: 'down' })
    expect(focused.at(-1)).toBe(h.find('md-outline-entry-4'))
    // Depth H2 drops Gamma from the count; right unfolds again.
    h.fire(h.find('md-outline-depth-2')!, { eventType: 'click' })
    expect(h.props(h.find('md-outline-entry-0')!)['aria-label']).toContain('2 hidden headings')
    // Enter jumps and marks Epsilon current; once focus leaves, the tab stop rests there.
    h.fire(h.find('md-outline-entry-4')!, { eventType: 'focus' })
    h.fire(h.find('md-outline-entry-4')!, { eventType: 'keyDown', key: 'enter' })
    h.fire(h.find('md-outline-entry-4')!, { eventType: 'blur' })
    expect(tab(4)).toBe(0)
    expect(tab(0)).toBe(-1)
    h.fire(h.find('md-outline-depth-6')!, { eventType: 'click' })
  } finally { h.close() }
})

test('a press outside ends the Select All claim, and a drag entering claims it again', async () => {
  const restore = setKeyPlatform('darwin')
  const selectionBefore = hasWindowSelection()
  const keyboardNavBefore = getNav().keyboardNav
  const h = harness()
  const selectAll = () => onWindowKeyDown({ key: 'a', modifiers: { cmd: true } } as never)
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5))
  try {
    h.render(<ThemeProvider><MarkdownPreview source={SOURCE} file="notes.md" /></ThemeProvider>)
    const root = h.find('markdown-preview')!
    h.fire(root, { eventType: 'focus' })
    selectAll()
    expect(armedPreviewCopy('First')).toBe(SOURCE.trimEnd())
    // A right press outside opens a menu whose Copy still takes the armed copy.
    h.fire(root, { eventType: 'mouseDownOutside', button: 2, isRightClick: true })
    await tick()
    expect(armedPreviewCopy('First')).toBe(SOURCE.trimEnd())
    // A left press outside ends the claim, but only after the tick, so a
    // press on a menu Copy item copies the whole file before it ends.
    h.fire(root, { eventType: 'mouseDownOutside', button: 0 })
    expect(armedPreviewCopy('First')).toBe(SOURCE.trimEnd())
    await tick()
    expect(armedPreviewCopy('First')).toBeNull()
    // Select All after the outside press arms nothing: the claim is gone,
    // so a word picked outside the preview copies only that word.
    selectAll()
    expect(armedPreviewCopy('First')).toBeNull()
    // A drag that started outside claims the preview as it enters, so its
    // covered sections stay painted and Select All arms this preview again.
    // A drag carrying no text selection, a tab say, claims nothing.
    h.fire(root, { eventType: 'mouseMove', pressedButton: 0 })
    selectAll()
    expect(armedPreviewCopy('First')).toBeNull()
    noteWindowSelectionChange(true)
    h.fire(root, { eventType: 'mouseMove', pressedButton: 0 })
    selectAll()
    expect(armedPreviewCopy('First')).toBe(SOURCE.trimEnd())
  } finally { noteWindowSelectionChange(selectionBefore); setNav({ keyboardNav: keyboardNavBefore }); h.close(); restore() }
})
