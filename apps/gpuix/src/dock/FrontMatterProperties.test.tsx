import { expect, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { ThemeProvider } from '../ui.tsx'
import { FrontMatterProperties } from './FrontMatterProperties.tsx'
import { splitFrontMatter } from './frontMatter.ts'

const docOf = (source: string) => {
  const parsed = splitFrontMatter(source)
  if (!parsed) throw new Error('expected front matter to parse')
  return parsed
}
const MANY = '---\ntitle: Hi\nstatus: draft\ntype: note\ncreated: 2026-12-01\nowner: Efri\n---\nBody\n'

test('several properties start folded with count and summary, one header stop opens the table', () => {
  const h = harness()
  try {
    h.render(<ThemeProvider><FrontMatterProperties doc={docOf(MANY)} editable onApply={() => null} /></ThemeProvider>)
    const header = h.find('fm-properties-header')!
    expect(h.props(header)['aria-expanded']).toBe(false)
    expect(h.props(header).tabIndex).toBe(0)
    expect(h.text()).toContain('status: draft')
    expect(h.text()).toContain('5')
    expect(h.find('fm-row-0')).toBeUndefined()
    expect(h.find('fm-add-key')).toBeUndefined()
    h.fire(header, { eventType: 'keyDown', key: 'enter' })
    expect(h.props(h.find('fm-properties-header')!)['aria-expanded']).toBe(true)
    expect(h.find('fm-row-0')).toBeDefined()
    expect(h.find('fm-add-key')).toBeDefined()
    h.fire(h.find('fm-properties-header')!, { eventType: 'click' })
    expect(h.find('fm-row-0')).toBeUndefined()
  } finally { h.close() }
})

test('two properties start open, and read-only files fold to the same summary', () => {
  const h = harness()
  try {
    h.render(<ThemeProvider><FrontMatterProperties doc={docOf('---\ntitle: Hi\nstatus: draft\n---\nB\n')} editable onApply={() => null} /></ThemeProvider>)
    expect(h.props(h.find('fm-properties-header')!)['aria-expanded']).toBe(true)
    expect(h.find('fm-row-0')).toBeDefined()
    h.render(<ThemeProvider><FrontMatterProperties key="ro" doc={docOf(MANY)} editable={false} onApply={() => null} /></ThemeProvider>)
    expect(h.props(h.find('fm-properties-header')!)['aria-expanded']).toBe(false)
    expect(h.text()).toContain('type: note')
    expect(h.find('fm-row-0')).toBeUndefined()
  } finally { h.close() }
})

test('folding keeps an unsaved draft for when the panel reopens', () => {
  const h = harness()
  try {
    h.render(<ThemeProvider><FrontMatterProperties doc={docOf(MANY)} editable onApply={() => null} /></ThemeProvider>)
    h.fire(h.find('fm-properties-header')!, { eventType: 'click' })
    h.fire(h.find('fm-value-0')!, { eventType: 'change', value: 'Unsaved title' })
    h.fire(h.find('fm-properties-header')!, { eventType: 'click' })
    expect(h.find('fm-value-0')).toBeUndefined()
    h.fire(h.find('fm-properties-header')!, { eventType: 'click' })
    expect(h.props(h.find('fm-value-0')!).value).toBe('Unsaved title')
  } finally { h.close() }
})
