import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { formatReleaseDate, parseReleaseHistory, releaseEntryFor, RELEASE_HISTORY, type ReleaseEntry } from './releaseHistory.ts'

const entry = (version: string): ReleaseEntry => ({ version, channel: 'Stable', date: null, summary: `Notes for ${version}`, links: [] })

describe('parseReleaseHistory', () => {
  test('parses headings, dates, prose, and links', () => {
    const parsed = parseReleaseHistory([
      '# Versions and what shipped',
      '',
      '### Stable 0.2.0 · 2027-01-05',
      '',
      'A paragraph with a [link](https://example.com) inside.',
      '',
      'Second paragraph.',
      '',
      '- [First change](https://example.com/1)',
      '- [Second change](https://example.com/2)',
      '- [[daemon] fix(usage): bracketed title](https://example.com/3)',
      '',
      '### Stable 0.1.0',
      '',
      'Older notes.',
    ].join('\n'))
    expect(parsed).toEqual([
      {
        version: '0.2.0', channel: 'Stable', date: '2027-01-05',
        summary: 'A paragraph with a link inside.\n\nSecond paragraph.',
        links: [
          { label: 'First change', url: 'https://example.com/1' },
          { label: 'Second change', url: 'https://example.com/2' },
          { label: '[daemon] fix(usage): bracketed title', url: 'https://example.com/3' },
        ],
      },
      { version: '0.1.0', channel: 'Stable', date: null, summary: 'Older notes.', links: [] },
    ])
  })

  test('parses the initial alpha heading', () => {
    const parsed = parseReleaseHistory('### Initial 0.1.0 alpha\n\nFirst build.\n')
    expect(parsed[0]).toMatchObject({ version: '0.1.0', channel: 'Initial', date: null })
  })
})

describe('bundled release history', () => {
  test('matches CHANGELOG.md (regenerate with bun apps/gpuix/scripts/gen-release-history.ts)', () => {
    const changelog = readFileSync(new URL('../../../../CHANGELOG.md', import.meta.url), 'utf8')
    expect(RELEASE_HISTORY).toEqual(parseReleaseHistory(changelog))
  })

  test('is newest first with notes for every version', () => {
    expect(RELEASE_HISTORY.length).toBeGreaterThan(1)
    for (const release of RELEASE_HISTORY) {
      expect(release.summary.length).toBeGreaterThan(0)
      expect(release.summary).not.toContain('](http')
    }
    const versions = RELEASE_HISTORY.map((release) => release.version)
    expect(versions).toEqual([...versions].sort((a, b) => {
      const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)]
      return y[0]! - x[0]! || y[1]! - x[1]! || y[2]! - x[2]!
    }))
  })
})

describe('releaseEntryFor', () => {
  const history = [entry('0.2.0'), entry('0.1.0')]
  test('exact version', () => expect(releaseEntryFor('0.1.0', history)?.version).toBe('0.1.0'))
  test('dev build gets the newest entry not newer than itself', () =>
    expect(releaseEntryFor('0.2.0-dev.3', history)?.version).toBe('0.1.0'))
  test('newer than every entry gets the newest', () =>
    expect(releaseEntryFor('9.9.9', history)?.version).toBe('0.2.0'))
  test('older than every entry gets nothing', () =>
    expect(releaseEntryFor('0.0.1', history)).toBeNull())
})

describe('formatReleaseDate', () => {
  test('formats in UTC regardless of local timezone', () => {
    expect(formatReleaseDate('2026-12-12')).toBe('Dec 12, 2026')
    expect(formatReleaseDate('2027-01-01')).toBe('Jan 1, 2027')
  })
  test('passes through an unparseable date', () => {
    expect(formatReleaseDate('soon')).toBe('soon')
  })
})
