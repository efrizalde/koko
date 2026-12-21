import { expect, test } from 'bun:test'
import { collectReferenceDefinitions } from '../transcript/markdown.tsx'
import { footnoteDefinitionLabels, splitMarkdownSections } from './markdownOutline.ts'
import { buildPreviewRows, type PreviewRow } from './previewRows.ts'
import { scanTaskItems } from './taskList.ts'

const rowsOf = (body: string, tasks = false) => buildPreviewRows(splitMarkdownSections(body).sections, {
  definitions: collectReferenceDefinitions(body),
  footnoteLabels: footnoteDefinitionLabels(body),
  tasks,
})
const textOf = (row: PreviewRow) => row.parts.map((part) => part.kind === 'text' ? part.text : `![${part.alt}](${part.source})`).join('')
const paragraphs = (count: number, word: string) => Array.from({ length: count }, (_, i) => `${word} paragraph ${i}.\n`).join('\n')

test('one row per section, the empty preamble left out, each read under its heading', () => {
  const rows = rowsOf('# One\n\nfirst\n\n## Two\n\nsecond\n')
  expect(rows.map((row) => [row.heading?.text ?? null, row.under])).toEqual([['One', 0], ['Two', 1]])
  const preamble = rowsOf('intro\n\n# One\n\nbody\n')
  expect(preamble.map((row) => [row.heading?.text ?? null, row.under])).toEqual([[null, -1], ['One', 0]])
  expect(new Set(preamble.map((row) => row.key)).size).toBe(preamble.length)
})

test('a long section becomes whole-block pieces; only the first carries the heading', () => {
  const body = `# Long\n\n${paragraphs(60, 'Long')}\n# Next\n\nend\n`
  const rows = rowsOf(body)
  const long = rows.filter((row) => row.under === 0)
  expect(long.length).toBeGreaterThan(1)
  expect(long[0]!.heading?.text).toBe('Long')
  expect(long.slice(1).every((row) => row.heading === null)).toBe(true)
  expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length)
  // The pieces are the section, cut only between blocks.
  const section = splitMarkdownSections(body).sections.find((s) => s.heading?.text === 'Long')!
  expect(long.map(textOf).join('')).toBe(section.text)
  expect(rows.at(-1)!.heading?.text).toBe('Next')
})

test('display math and <details> keep their section whole', () => {
  for (const block of ['$$\na = b\n\nc = d\n$$\n', '<details>\n<summary>More</summary>\n\nhidden\n\n</details>\n']) {
    const rows = rowsOf(`# S\n\n${paragraphs(40, 'Text')}\n${block}\n${paragraphs(40, 'More')}`)
    expect(rows.length).toBe(1)
  }
})

test('task items are numbered in document order across rows and sections', () => {
  const tasks = (from: number) => Array.from({ length: 20 }, (_, i) => `- [${(from + i) % 2 ? 'x' : ' '}] task ${from + i}\n\n${paragraphs(1, 'Note')}`).join('\n')
  const body = `# A\n\n${tasks(0)}\n# B\n\n${tasks(20)}`
  const rows = rowsOf(body, true)
  expect(rows.length).toBeGreaterThan(2)
  const numbered: [number, string][] = []
  for (const row of rows) {
    let ordinal = row.taskStart
    for (const part of row.parts) {
      if (part.kind !== 'text' || !part.tasks) continue
      for (const segment of part.tasks) if (segment.kind === 'task') numbered.push([ordinal++, segment.item.label])
    }
  }
  expect(numbered).toEqual(scanTaskItems(body).map((item, i) => [i, item.label]))
})

test('without interactive tasks, rows keep task lines as Markdown', () => {
  const rows = rowsOf('# A\n\n- [ ] one\n- [x] two\n')
  expect(rows[0]!.parts.every((part) => part.kind !== 'text' || part.tasks === null)).toBe(true)
  expect(rows[0]!.taskStart).toBe(0)
})

test('a citation whose footnote is defined in another piece reads as its label', () => {
  const body = `# Notes\n\nSee [^1] here.\n\n${paragraphs(60, 'Filler')}\n[^1]: The note.\n`
  const rows = rowsOf(body)
  expect(rows.length).toBeGreaterThan(1)
  expect(textOf(rows[0]!)).toContain('See [1] here.')
  expect(textOf(rows.at(-1)!)).toContain('[^1]: The note.')
})

test('images split out of a row resolve reference definitions from anywhere in the body', () => {
  const rows = rowsOf('# Pics\n\n![Logo][logo]\n\n# Refs\n\n[logo]: assets/logo.png\n')
  const image = rows[0]!.parts.find((part) => part.kind === 'image')
  expect(image).toMatchObject({ kind: 'image', source: 'assets/logo.png', alt: 'Logo' })
})
