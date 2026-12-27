import { expect, test } from 'bun:test'
import { VT } from './vt.ts'
import { announcementText, caretLine, newCompletedLines, recalledAnnouncement, terminalSearchSpoken, visibleTerminalLines } from './screenReader.ts'

test('the mirror reads the visible lines in order, prompt included, blanks dropped', () => {
  const vt = new VT(20, 4)
  vt.write('bun test\r\n 3 pass\r\n$ ')
  expect(visibleTerminalLines(vt.screen, vt.pens).map(line => line.text)).toEqual(['bun test', ' 3 pass', '$'])
})

test('only newly completed lines announce, never the prompt or old lines again', () => {
  const vt = new VT(20, 4)
  vt.write('$ ls\r\nfile.txt\r\n$ ')
  const first = newCompletedLines(vt.lines(), 2, 0, vt.pens)
  expect(first.texts).toEqual(['$ ls', 'file.txt'])
  // Scrolling or re-rendering the same screen announces nothing.
  expect(newCompletedLines(vt.lines(), 2, first.watermark, vt.pens).texts).toEqual([])
  vt.write('pwd\r\n/work\r\n$ ')
  const next = newCompletedLines(vt.lines(), 4, first.watermark, vt.pens)
  expect(next.texts).toEqual(['$ pwd', '/work'])
})

test('bulk output announces only its tail, capped', () => {
  const texts = Array.from({ length: 500 }, (_, i) => `line ${i} ${'x'.repeat(100)}`)
  const said = announcementText(texts)
  expect(said.length).toBeLessThanOrEqual(600)
  expect(said).toContain('line 499')
  expect(said).not.toContain('line 400')
})

test('the caret line joins wrapped rows and counts characters before the caret', () => {
  const vt = new VT(10, 4)
  vt.write('$ echo abcdefghij')
  expect(caretLine(vt.lines(), vt.y, vt.x, vt.pens)).toEqual({ text: '$ echo abcdefghij', offset: 17 })
  // Caret moved back into the first wrapped row.
  expect(caretLine(vt.lines(), 0, 7, vt.pens)).toEqual({ text: '$ echo abcdefghij', offset: 7 })
})

test('concealed cells read as blank in the mirror, announcements and caret line', () => {
  const vt = new VT(20, 4)
  vt.write('Password: \x1b[8msecret\x1b[28m\r\n$ ')
  expect(visibleTerminalLines(vt.screen, vt.pens).map(line => line.text)).toEqual(['Password:', '$'])
  expect(newCompletedLines(vt.lines(), 1, 0, vt.pens).texts).toEqual(['Password:'])
  const typing = new VT(20, 4)
  typing.write('$ \x1b[8msecret')
  expect(caretLine(typing.lines(), typing.y, typing.x, typing.pens)).toEqual({ text: '$', offset: 8 })
})

test('a recall announces the redrawn line once, an unchanged line stays silent', () => {
  const before = { text: '$', offset: 2 }
  const recalled = { text: '$ git status', offset: 12 }
  expect(recalledAnnouncement(before, recalled)).toBe('$ git status')
  expect(recalledAnnouncement(recalled, recalled)).toBeNull()
  // Down past the newest entry recalls the empty line, and a caret-only
  // move to the end of the same command still announces it.
  expect(recalledAnnouncement(recalled, before)).toBe('$')
  expect(recalledAnnouncement({ text: '$ ls', offset: 2 }, { text: '$ ls', offset: 4 })).toBe('$ ls')
})

test('a finished command row names its exit code in the mirror', () => {
  const vt = new VT(40, 4)
  vt.write('$ false\r\n\x1b]133;C\x07\x1b]133;D;1\x07$ ')
  expect(visibleTerminalLines(vt.lines(), vt.pens).map(line => line.text)).toEqual(['$ false (exit code 1)', '$'])
})

test('the scrollback search counter speaks its line, or no match', () => {
  expect(terminalSearchSpoken('error', 41)).toBe('Line 42.')
  expect(terminalSearchSpoken('error', -1)).toBe('No match.')
})

test('opening scrollback search with no query stays silent', () => {
  expect(terminalSearchSpoken('', -1)).toBe('')
})
