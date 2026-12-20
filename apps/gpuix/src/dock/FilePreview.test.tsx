// The table preview's cell selection and copy (#191): click, Shift+click and
// arrows pick a rectangle, Ctrl/Cmd+C copies it as tab-separated text through
// the injected clipboard write, no selection leaves the chord alone, and a
// failed copy shows inline with a retry instead of failing silently.
import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'

const { HtmlPreview, TablePreview } = await import('./FilePreview.tsx')
const { ThemeProvider } = await import('../ui.tsx')

const SOURCE = 'name,count\nAda,3\nBo,10\nCy,2\n'
const tick = () => Bun.sleep(30)

function tableHarness(copy: (text: string) => Promise<void>) {
  const h = harness()
  h.render(<ThemeProvider><TablePreview source={SOURCE} path="data.csv" copy={copy} /></ThemeProvider>)
  return h
}

test('click and Shift+click select a rectangle and Ctrl+C copies it tab-separated', async () => {
  const copied: string[] = []
  const h = tableHarness(async (text) => { copied.push(text) })
  try {
    h.fire(h.find('file-table-cell-0-0')!, { eventType: 'mouseDown', button: 0 })
    h.fire(h.find('file-table-cell-1-1')!, { eventType: 'mouseDown', button: 0, modifiers: { shift: true } })
    expect(h.text()).toContain('2 × 2 selected')
    expect(h.props(h.find('file-table-cell-1-1')!)['aria-selected']).toBe(true)
    h.fire(h.find('file-table-grid')!, { eventType: 'keyDown', key: 'c', modifiers: { ctrl: true } })
    await tick()
    expect(copied).toEqual(['Ada\t3\nBo\t10'])
    expect(h.find('file-table-copy-problem')).toBeUndefined()
  } finally { h.close() }
})

test('arrows move the selection, Shift extends it, and Cmd+C copies one cell', async () => {
  const copied: string[] = []
  const h = tableHarness(async (text) => { copied.push(text) })
  try {
    const grid = h.find('file-table-grid')!
    h.fire(grid, { eventType: 'keyDown', key: 'down' })
    h.fire(grid, { eventType: 'keyDown', key: 'down' })
    h.fire(grid, { eventType: 'keyDown', key: 'right', modifiers: { shift: true } })
    h.fire(grid, { eventType: 'keyDown', key: 'c', modifiers: { cmd: true } })
    await tick()
    expect(copied).toEqual(['Bo\t10'])
  } finally { h.close() }
})

test('copy with no cell selection does not touch the clipboard', async () => {
  const copied: string[] = []
  const h = tableHarness(async (text) => { copied.push(text) })
  try {
    h.fire(h.find('file-table-grid')!, { eventType: 'keyDown', key: 'c', modifiers: { ctrl: true } })
    await tick()
    expect(copied).toEqual([])
  } finally { h.close() }
})

test('a failed copy shows inline and retries the same text', async () => {
  const copied: string[] = []
  let attempts = 0
  const h = tableHarness(async (text) => { attempts++; if (attempts === 1) throw new Error('Copying needs xclip or xsel. Install it, then try again.'); copied.push(text) })
  try {
    h.fire(h.find('file-table-cell-2-0')!, { eventType: 'mouseDown', button: 0 })
    h.fire(h.find('file-table-grid')!, { eventType: 'keyDown', key: 'c', modifiers: { ctrl: true } })
    await tick()
    expect(h.find('file-table-copy-problem')).toBeDefined()
    expect(h.text()).toContain('copy the selected cells')
    h.fire(h.find('file-table-copy-problem-primary')!, { eventType: 'click', x: 140, y: 220 })
    await tick()
    expect(attempts).toBe(2)
    expect(copied).toEqual(['Cy'])
    expect(h.find('file-table-copy-problem')).toBeUndefined()
  } finally { h.close() }
})

test('HTML preview draws inert blocks and states its limits', () => {
  const h = harness()
  try {
    h.render(<ThemeProvider><HtmlPreview source={'<title>Report</title><h1>Sales</h1><p>Up <a href="https://example.invalid/">this week</a>.</p><script>alert(1)</script><table><tr><th>Month</th></tr><tr><td>May</td></tr></table>'} /></ThemeProvider>)
    expect(h.find('file-html-preview')).toBeDefined()
    expect(h.text()).toContain('Sales')
    expect(h.text()).toContain('Up this week.')
    expect(h.text()).toContain('May')
    expect(h.text()).toContain('Read-only preview. Scripts, links and images are off.')
    expect(h.text()).not.toContain('alert')
    expect(h.text()).not.toContain('example.invalid')
  } finally { h.close() }
})

test('HTML with no readable text names the reason instead of a blank pane', () => {
  const h = harness()
  try {
    h.render(<ThemeProvider><HtmlPreview source={'<script>alert(1)</script>'} /></ThemeProvider>)
    expect(h.text()).toContain("Couldn't preview this HTML")
    expect(h.text()).toContain('No readable text was found in this HTML. Switch to Source to read it.')
  } finally { h.close() }
})
