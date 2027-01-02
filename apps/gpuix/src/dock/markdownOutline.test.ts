import { expect, test } from 'bun:test'
import { collapsibleHeadings, footnoteDefinitionLabels, headingHasChildren, hiddenHeadingCount, inlineHeadingText, outlineMoveTarget, splitMarkdownSections, visibleHeadings } from './markdownOutline.ts'

const outline = (body: string) => splitMarkdownSections(body).headings.map((h) => [h.level, h.text])

test('ATX headings at every depth, closing hashes and inline markup stripped', () => {
  const body = ['# Title ##', 'text', '## **Bold** and `code`', '### [Link](https://example.com) ![Alt](a.png)', '###### Deep', '####### Not a heading', '#NoSpace'].join('\n')
  expect(outline(body)).toEqual([[1, 'Title'], [2, 'Bold and code'], [3, 'Link Alt'], [6, 'Deep']])
})

test('setext headings claim their paragraph, thematic breaks do not', () => {
  const body = ['Intro paragraph', '', 'Main title', '==========', '', 'body', '', 'Section', '-------', '', '---', '', 'after the break'].join('\n')
  expect(outline(body)).toEqual([[1, 'Main title'], [2, 'Section']])
})

test('a multi-line setext heading joins its lines and opens its section at the first', () => {
  const { headings, sections } = splitMarkdownSections('before\n\nLong title\nwraps here\n===\nbody')
  expect(headings).toEqual([{ index: 0, level: 1, text: 'Long title wraps here', line: 2 }])
  expect(sections.map((s) => s.text)).toEqual(['before\n', 'Long title\nwraps here\n===\nbody'])
})

test('headings inside fences, quotes, details, comments, and indented code are not outline entries', () => {
  const body = [
    '# Real', '', '```md', '# Fenced', '```', '', '~~~', '## Also fenced', '~~~~', '',
    '> # Quoted', '', '<details>', '# Hidden', '</details>', '', '<!--', '# Commented', '-->', '',
    '    # Indented code', '', '- item', '  # List continuation', '', '## Real too',
  ].join('\n')
  expect(outline(body)).toEqual([[1, 'Real'], [2, 'Real too']])
})

test('a details block that opens and closes on one line does not hide later headings', () => {
  const body = [
    '# Real', '', '<details><summary>More</summary>Hidden text</details>', '', '## Real too', '',
    '<details><details></details>', '# Hidden', '</details>', '', '### Real three',
  ].join('\n')
  expect(outline(body)).toEqual([[1, 'Real'], [2, 'Real too'], [3, 'Real three']])
})

test('a table delimiter row is not a setext underline', () => {
  expect(outline('| a | b |\n| --- | --- |\n| 1 | 2 |\n\n# After')).toEqual([[1, 'After']])
})

test('sections split at headings and keep the preamble first', () => {
  const { sections } = splitMarkdownSections('intro\n\n# One\nfirst\n\n## Two\nsecond\n')
  expect(sections.map((s) => [s.heading?.text ?? null, s.text])).toEqual([
    [null, 'intro\n'],
    ['One', '# One\nfirst\n'],
    ['Two', '## Two\nsecond\n'],
  ])
})

test('a document with no headings is one preamble section', () => {
  const { headings, sections } = splitMarkdownSections('just text\n')
  expect(headings).toEqual([])
  expect(sections).toEqual([{ heading: null, text: 'just text\n' }])
})

test('depth filter applies immediately and collapsed subtrees fold', () => {
  const { headings } = splitMarkdownSections('# A\n## B\n### C\n## D\n# E\n## F')
  const texts = (depth: number, collapsed = new Set<number>()) => visibleHeadings(headings, depth, collapsed).map((h) => h.text)
  expect(texts(6)).toEqual(['A', 'B', 'C', 'D', 'E', 'F'])
  expect(texts(1)).toEqual(['A', 'E'])
  expect(texts(2)).toEqual(['A', 'B', 'D', 'E', 'F'])
  expect(texts(6, new Set([0]))).toEqual(['A', 'E', 'F'])
  expect(texts(6, new Set([1]))).toEqual(['A', 'B', 'D', 'E', 'F'])
  expect(headingHasChildren(headings, 0)).toBe(true)
  expect(headingHasChildren(headings, 2)).toBe(false)
  expect(collapsibleHeadings(headings)).toEqual([0, 1, 4])
})

test('inline heading text decodes entities and escapes', () => {
  expect(inlineHeadingText('Fish &amp; Chips \\#1 &lt;tag&gt;')).toBe('Fish & Chips #1 <tag>')
  expect(inlineHeadingText('snake_case stays, _emphasis_ goes')).toBe('snake_case stays, emphasis goes')
  expect(inlineHeadingText('A &#X41; &#65;')).toBe('A A A')
  // Out of range, surrogate, and null references stay as written, never throw.
  expect(inlineHeadingText('A &#x110000; &#1114112; &#xD800; &#0;')).toBe('A &#x110000; &#1114112; &#xD800; &#0;')
  expect(outline('# A &#x110000; B')).toEqual([[1, 'A &#x110000; B']])
})

test('footnote definition labels skip fenced code', () => {
  expect([...footnoteDefinitionLabels('text[^a]\n\n[^a]: note\n\n```\n[^b]: fenced\n```')]).toEqual(['a'])
})

test('a folded entry counts what unfolding reveals, within depth and nested folds', () => {
  const { headings } = splitMarkdownSections('# A\n## B\n### C\n## D\n# E\n## F')
  expect(hiddenHeadingCount(headings, 0, 6, new Set([0]))).toBe(3)
  expect(hiddenHeadingCount(headings, 0, 2, new Set([0]))).toBe(2)
  expect(hiddenHeadingCount(headings, 0, 1, new Set([0]))).toBe(0)
  // B stays folded under A, so unfolding A reveals B and D, not C.
  expect(hiddenHeadingCount(headings, 0, 6, new Set([0, 1]))).toBe(2)
  expect(hiddenHeadingCount(headings, 1, 6, new Set([1]))).toBe(1)
  expect(hiddenHeadingCount(headings, 2, 6, new Set())).toBe(0)
})

test('arrow, Home and End targets move between visible entries and stop at the ends', () => {
  const { headings } = splitMarkdownSections('# A\n## B\n### C\n## D\n# E')
  const visible = visibleHeadings(headings, 6, new Set([1]))
  expect(visible.map((h) => h.text)).toEqual(['A', 'B', 'D', 'E'])
  expect(outlineMoveTarget(visible, 0, 'down')).toBe(1)
  expect(outlineMoveTarget(visible, 1, 'down')).toBe(3)
  expect(outlineMoveTarget(visible, 3, 'up')).toBe(1)
  expect(outlineMoveTarget(visible, 0, 'up')).toBe(0)
  expect(outlineMoveTarget(visible, 4, 'down')).toBe(4)
  expect(outlineMoveTarget(visible, 3, 'home')).toBe(0)
  expect(outlineMoveTarget(visible, 3, 'end')).toBe(4)
  expect(outlineMoveTarget(visible, 2, 'down')).toBeNull()
})
