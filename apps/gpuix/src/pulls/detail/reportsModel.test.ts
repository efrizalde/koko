import { describe, expect, test } from 'bun:test'
import { reportKindWord, reportSize } from './reportsModel.ts'

describe('report words', () => {
  test('sizes stay short', () => {
    expect(reportSize(812)).toBe('812 B')
    expect(reportSize(46 * 1024)).toBe('46 KB')
    expect(reportSize(1.25 * 1024 * 1024)).toBe('1.3 MB')
    expect(reportSize(-1)).toBe('')
  })
  test('HTML is named as source, never as a preview', () => {
    expect(reportKindWord('html')).toBe('HTML source')
    expect(reportKindWord('markdown')).toBe('Markdown')
  })
})
