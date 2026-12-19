import { describe, expect, test } from 'bun:test'
import { armedPreviewCopy, armPreviewSelectAll, disarmPreviewSelectAll, wholePreviewCopy } from './previewCopy.ts'

const sections = Array.from({ length: 300 }, (_, i) => `## Section ${i}\n\nBody of section ${i}, with enough words to anchor a line.`)
const source = sections.join('\n\n')
const painted = (from: number, to: number) =>
  sections.slice(from, to).map((section) => section.replace(/^## /, '')).join('\n\n')

describe('copying a whole Markdown preview', () => {
  test('Select All at the top, middle, and bottom copies the complete file', () => {
    expect(wholePreviewCopy(painted(0, 8), source)).toBe(source)
    expect(wholePreviewCopy(painted(140, 148), source)).toBe(source)
    expect(wholePreviewCopy(painted(292, 300), source)).toBe(source)
  })

  test('selected text outside the preview stays on either side', () => {
    const selection = `Chat line before.\n\n${painted(140, 148)}\n\nChat line after.`
    expect(wholePreviewCopy(selection, source)).toBe(`Chat line before.\n\n${source}\n\nChat line after.`)
  })

  test('a short file already fully selected keeps the native copy', () => {
    const short = '## Title\n\nOne short body line that is long enough to anchor.'
    expect(wholePreviewCopy('Title\n\nOne short body line that is long enough to anchor.', short)).toBeNull()
  })

  test('a selection with no chunk of the file is left alone', () => {
    expect(wholePreviewCopy('Some other text entirely, long enough to matter here.', source)).toBeNull()
    expect(wholePreviewCopy(null, source)).toBeNull()
    expect(wholePreviewCopy(painted(0, 8), '')).toBeNull()
  })

  test('rendered markers still anchor their source lines', () => {
    const marked = '## Start\n\nA **bold** claim and a [link](https://example.com) here.\n\n- [ ] Ship the thing\n\n' + source
    const selection = 'Start\n\nA bold claim and a link here.\n\nShip the thing'
    expect(wholePreviewCopy(selection, marked)).toBe(marked)
  })

  test('only an armed Select All swaps the copy, and the source is read at copy time', () => {
    disarmPreviewSelectAll()
    expect(armedPreviewCopy(painted(0, 8))).toBeNull()
    let current = source
    armPreviewSelectAll(() => current)
    current = `${source}\n\n## Unsaved tail\n\nEdited in the buffer, not yet on disk.`
    expect(armedPreviewCopy(painted(0, 8))).toBe(current)
    disarmPreviewSelectAll()
    expect(armedPreviewCopy(painted(0, 8))).toBeNull()
  })
})
