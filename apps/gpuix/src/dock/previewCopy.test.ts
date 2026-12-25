import { describe, expect, test } from 'bun:test'
import { armedPreviewCopy, armPreviewSelectAll, claimPreviewFocus, claimPreviewSelection, disarmPreviewSelectAll, previewSelectionClaimed, releasePreviewSelection, wholePreviewCopy } from './previewCopy.ts'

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

  test('a selection with no recognisable chunk still copies the whole file, never a silent part', () => {
    // Armed means Select All was pressed in the preview; a painted chunk of
    // diagrams or images anchors on no words, and a partial copy is the bug.
    expect(wholePreviewCopy('Some other text entirely, long enough to matter here.', source)).toBe(source)
    expect(wholePreviewCopy(null, source)).toBeNull()
    expect(wholePreviewCopy(painted(0, 8), '')).toBeNull()
  })

  test('hard-wrapped paragraphs anchor word by word, outside text kept', () => {
    const wrapped = Array.from({ length: 300 }, (_, i) =>
      `Paragraph ${i} begins here and keeps going\nacross a second wrapped source line\nand a third line to finish it off.`)
    const file = wrapped.join('\n\n')
    const chunk = wrapped.slice(140, 148).map((paragraph) => paragraph.replace(/\n/g, ' ')).join('\n\n')
    expect(wholePreviewCopy(chunk, file)).toBe(file)
    expect(wholePreviewCopy(`Chat before.\n\n${chunk}\n\nChat after.`, file))
      .toBe(`Chat before.\n\n${file}\n\nChat after.`)
  })

  test('a table chunk copies the whole file, outside text kept', () => {
    const rows = Array.from({ length: 300 }, (_, i) => `| name${i} | value ${i} |`)
    const file = `| Name | Value |\n| --- | --- |\n${rows.join('\n')}`
    const chunk = rows.slice(140, 148).map((row) => row.replace(/\|/g, '').trim().replace(/\s+/g, '\t')).join('\n')
    expect(wholePreviewCopy(`Chat before.\n\n${chunk}`, file)).toBe(`Chat before.\n\n${file}`)
  })

  test('code fences and list numbers do not break the chunk', () => {
    const fenced = Array.from({ length: 300 }, (_, i) => `\`\`\`ts\nconst value${i} = ${i};\n\`\`\``).join('\n\n')
    const code = Array.from({ length: 8 }, (_, i) => `const value${140 + i} = ${140 + i};`).join('\n')
    expect(wholePreviewCopy(code, fenced)).toBe(fenced)
    const listed = Array.from({ length: 300 }, (_, i) => `${i + 1}. Item number ${i} with words`).join('\n')
    const items = Array.from({ length: 8 }, (_, i) => `${141 + i}. Item number ${140 + i} with words`).join('\n')
    expect(wholePreviewCopy(items, listed)).toBe(listed)
  })

  test('a short painted chunk keeps the selected text around it', () => {
    const file = `## A\n\n${source}`
    expect(wholePreviewCopy('Chat before.\n\nA\n\nChat after.', file))
      .toBe(`Chat before.\n\n${file}\n\nChat after.`)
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
    const owner = {}
    claimPreviewSelection(owner, () => current)
    expect(armPreviewSelectAll(owner)).toBe(true)
    current = `${source}\n\n## Unsaved tail\n\nEdited in the buffer, not yet on disk.`
    expect(armedPreviewCopy(painted(0, 8))).toBe(current)
    disarmPreviewSelectAll()
    expect(armedPreviewCopy(painted(0, 8))).toBeNull()
  })

  test('an armed Select All with no selectable painted text copies the whole file', () => {
    // A painted chunk of diagrams or images leaves an empty native selection;
    // copying nothing would lose the file just as silently as a part of it.
    disarmPreviewSelectAll()
    expect(armedPreviewCopy(null)).toBeNull()
    expect(armedPreviewCopy('')).toBeNull()
    const owner = {}
    claimPreviewSelection(owner, () => source)
    expect(armPreviewSelectAll(owner)).toBe(true)
    expect(armedPreviewCopy(null)).toBe(source)
    expect(armedPreviewCopy('')).toBe(source)
    expect(armedPreviewCopy('  \n ')).toBe(source)
    disarmPreviewSelectAll()
    const empty = {}
    claimPreviewSelection(empty, () => '')
    expect(armPreviewSelectAll(empty)).toBe(true)
    expect(armedPreviewCopy(null)).toBeNull()
    disarmPreviewSelectAll()
  })

  test("one preview unmounting does not disarm another preview's Select All", () => {
    const owner = {}
    claimPreviewSelection(owner, () => source)
    expect(armPreviewSelectAll(owner)).toBe(true)
    releasePreviewSelection({})
    expect(armedPreviewCopy(painted(0, 8))).toBe(source)
    releasePreviewSelection(owner)
    expect(armedPreviewCopy(painted(0, 8))).toBeNull()
    expect(previewSelectionClaimed(owner)).toBe(false)
  })

  test('Select All arms only the preview last pressed in, never an earlier one', () => {
    // The dock, a file tab, and a skill page can each hold a preview. A press
    // in each used to leave every one ready to arm, and the last key handler
    // to run copied its file whole, whichever preview Select All was in.
    const dock = {}
    const tab = {}
    const dockSource = source.replaceAll('Section', 'Dock section')
    claimPreviewSelection(dock, () => dockSource)
    claimPreviewSelection(tab, () => source)
    expect(previewSelectionClaimed(dock)).toBe(false)
    expect(previewSelectionClaimed(tab)).toBe(true)
    expect(armPreviewSelectAll(dock)).toBe(false)
    expect(armedPreviewCopy(painted(0, 8))).toBeNull()
    expect(armPreviewSelectAll(tab)).toBe(true)
    expect(armedPreviewCopy(painted(0, 8))).toBe(source)
    // A new press ends the armed copy and moves the claim.
    claimPreviewSelection(dock, () => dockSource)
    expect(armedPreviewCopy(painted(0, 8))).toBeNull()
    expect(armPreviewSelectAll(dock)).toBe(true)
    expect(armedPreviewCopy(painted(0, 8).replaceAll('Section', 'Dock section'))).toBe(dockSource)
    releasePreviewSelection(dock)
  })

  test('Select All with no press in any preview arms nothing', () => {
    const owner = {}
    releasePreviewSelection(owner)
    expect(armPreviewSelectAll(owner)).toBe(false)
    expect(armedPreviewCopy(painted(0, 8))).toBeNull()
  })

  test('keyboard focus claims a preview never pressed in, so Select All arms it', () => {
    const owner = {}
    claimPreviewFocus(owner, () => source)
    expect(previewSelectionClaimed(owner)).toBe(true)
    expect(armPreviewSelectAll(owner)).toBe(true)
    expect(armedPreviewCopy(painted(140, 148))).toBe(source)
    // Focus moving inside the same preview, to its outline say, keeps the arm.
    claimPreviewFocus(owner, () => source)
    expect(armedPreviewCopy(painted(140, 148))).toBe(source)
    // Focus moving to another preview ends the first preview's arm.
    const other = {}
    claimPreviewFocus(other, () => source)
    expect(armedPreviewCopy(painted(140, 148))).toBeNull()
    expect(armPreviewSelectAll(owner)).toBe(false)
    releasePreviewSelection(other)
  })
})
