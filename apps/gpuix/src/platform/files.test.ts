import { expect, test } from 'bun:test'
import { htmlFileName, markdownFileName } from './files.ts'

test('an export name keeps one extension, in any case or long form', () => {
  expect(markdownFileName('Notes')).toBe('Notes.md')
  expect(markdownFileName('Notes.md')).toBe('Notes.md')
  expect(markdownFileName('Notes.MD')).toBe('Notes.md')
  expect(markdownFileName('Notes.markdown')).toBe('Notes.md')
  expect(markdownFileName('Notes.MARKDOWN')).toBe('Notes.md')
  expect(htmlFileName('Page')).toBe('Page.html')
  expect(htmlFileName('Page.html')).toBe('Page.html')
  expect(htmlFileName('Page.HTML')).toBe('Page.html')
  expect(htmlFileName('Page.htm')).toBe('Page.html')
  expect(htmlFileName('Page.HTM')).toBe('Page.html')
})
