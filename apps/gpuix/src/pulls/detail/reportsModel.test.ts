import { describe, expect, test } from 'bun:test'
import { reportArtifactLabel, reportFileLabel, reportKindWord, reportSize } from './reportsModel.ts'

describe('report words', () => {
  test('sizes stay short', () => {
    expect(reportSize(812)).toBe('812 B')
    expect(reportSize(46 * 1024)).toBe('46 KB')
    expect(reportSize(1.25 * 1024 * 1024)).toBe('1.3 MB')
    expect(reportSize(1023.5 * 1024 - 1)).toBe('1023 KB')
    expect(reportSize(1024 * 1024 - 1)).toBe('1 MB')
    expect(reportSize(-1)).toBe('')
  })
  test('HTML is named as source, never as a preview', () => {
    expect(reportKindWord('html')).toBe('HTML source')
    expect(reportKindWord('markdown')).toBe('Markdown')
  })
  test('row labels carry size, expired, and too large', () => {
    expect(reportArtifactLabel('coverage', 46 * 1024, false)).toBe('coverage report, 46 KB')
    expect(reportArtifactLabel('coverage', 46 * 1024, true)).toBe('coverage report, Expired')
    expect(reportFileLabel('out/index.html', 'html', false)).toBe('out/index.html, HTML source')
    expect(reportFileLabel('out/big.md', 'markdown', true)).toBe('out/big.md, Too large')
  })
})
