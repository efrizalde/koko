import { expect, test } from 'bun:test'
import { VT } from './vt.ts'
import { announcementText, newCompletedLines, visibleTerminalLines } from './screenReader.ts'

test('the mirror reads the visible lines in order, prompt included, blanks dropped', () => {
  const vt = new VT(20, 4)
  vt.write('bun test\r\n 3 pass\r\n$ ')
  expect(visibleTerminalLines(vt.screen).map(line => line.text)).toEqual(['bun test', ' 3 pass', '$'])
})

test('only newly completed lines announce, never the prompt or old lines again', () => {
  const vt = new VT(20, 4)
  vt.write('$ ls\r\nfile.txt\r\n$ ')
  const first = newCompletedLines(vt.lines(), 2, 0)
  expect(first.texts).toEqual(['$ ls', 'file.txt'])
  // Scrolling or re-rendering the same screen announces nothing.
  expect(newCompletedLines(vt.lines(), 2, first.watermark).texts).toEqual([])
  vt.write('pwd\r\n/work\r\n$ ')
  const next = newCompletedLines(vt.lines(), 4, first.watermark)
  expect(next.texts).toEqual(['$ pwd', '/work'])
})

test('bulk output announces only its tail, capped', () => {
  const texts = Array.from({ length: 500 }, (_, i) => `line ${i} ${'x'.repeat(100)}`)
  const said = announcementText(texts)
  expect(said.length).toBeLessThanOrEqual(600)
  expect(said).toContain('line 499')
  expect(said).not.toContain('line 400')
})
