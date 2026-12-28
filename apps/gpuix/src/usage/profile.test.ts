import { describe, expect, test } from 'bun:test'
import type { UsageRow } from '../../../../packages/koko-client/src/types.ts'
import { calendarCaption, calendarCellSize, calendarGap, calendarMonths, calendarWeeks, dayLevel, daySummary, dayUnknown, highlights, mostWorked, tokenCalendar } from './profile.ts'

const usage = (input: number, output: number) => ({ input_tokens: input, output_tokens: output, cache_read_tokens: 0, cache_write_tokens: 0 })
const row = (key: string, turns: number, tokens = 0, unmeasured = 0): UsageRow => ({ key, turns, unmeasured_turns: unmeasured, usage: usage(tokens, 0), cost_usd: 0 }) as unknown as UsageRow
const tokens = (n: number) => `${n}`

describe('highlights', () => {
  test('most worked is by turns, so unknown tokens never decide it', () => {
    expect(mostWorked([row('api', 3, 10), row('web', 5, 0, 5)])?.row.key).toBe('web')
    expect(mostWorked([])).toBeNull()
  })

  test('each breakdown names its leader, share, raw key, and accessible label, and unknown keys say so', () => {
    const out = highlights({
      projects: [row('unknown', 6), row('api', 4)],
      providers: [row('codex', 1), row('claude-code', 9)],
      models: [],
    }, { provider: (key) => key.toUpperCase() })
    expect(out.map((h) => [h.title, h.label, h.value, h.winnerKey, h.share, h.totalTurns, h.detail])).toEqual([
      ['Project', 'Most-worked project', 'Unknown project', 'unknown', 60, 10, '60% of 10 turns'],
      ['Agent', 'Top agent', 'CLAUDE-CODE', 'claude-code', 90, 10, '90% of 10 turns'],
    ])
  })
})

describe('token calendar', () => {
  const now = new Date(2026, 11, 27, 15) // Sunday 27 December 2026
  test('folds local hours into days, Monday first, tracks outlined days, and leaves future days empty', () => {
    const calendar = tokenCalendar([row('2026-12-21T09', 2, 100), row('2026-12-21T22', 1, 50), row('2026-12-27T08', 1, 0, 1), row('unknown', 4)], 2, now)
    expect(calendar.weeks.length).toBe(2)
    expect(calendar.weeks[0]![0]!.day).toBe('2026-12-14')
    const monday = calendar.weeks[1]![0]!
    expect([monday.day, monday.turns, monday.tokens]).toEqual(['2026-12-21', 3, 150])
    const sunday = calendar.weeks[1]![6]!
    expect(dayUnknown(sunday)).toBe(true)
    expect(calendar).toMatchObject({ tokens: 150, turns: 4, unknownTurns: 5, activeDays: 2, maxTokens: 150, hasOutlinedDays: true })
    expect(calendarCaption(calendar, tokens)).toBe('150 tokens · 2 active days · 5 turns with unknown usage')
  })

  test('a week that runs past today marks the rest as not yet and reports no outlined days when none are unmeasured', () => {
    const wednesday = new Date(2026, 11, 23, 9)
    const calendar = tokenCalendar([], 1, wednesday)
    expect(calendar.weeks[0]!.map((cell) => cell.future)).toEqual([false, false, false, true, true, true, true])
    expect(calendar.hasOutlinedDays).toBe(false)
    expect(calendarCaption(calendar, tokens, 52)).toBe('No turns in the last 52 weeks')
    expect(calendarCaption(calendar, tokens, 26)).toBe('No turns in the last 26 weeks')
  })

  test('levels grow with tokens, and unknown days get no fill', () => {
    const cell = (turns: number, t: number, unmeasured = 0) => ({ day: 'd', turns, tokens: t, unmeasured, future: false })
    expect(dayLevel(cell(0, 0), 100)).toBe(0)
    expect(dayLevel(cell(2, 0, 2), 100)).toBe(0)
    expect(dayLevel(cell(1, 1), 100)).toBe(1)
    expect(dayLevel(cell(1, 100), 100)).toBe(4)
    expect(daySummary(cell(2, 0, 2), 'Dec 27', tokens)).toBe('Dec 27: 2 turns, tokens unknown')
    expect(daySummary(cell(3, 90, 1), 'Dec 27', tokens)).toBe('Dec 27: 3 turns, 90 tokens, 1 without usage')
  })

  test('places month labels on month boundaries and skips column 0 when column 1 opens a new month', () => {
    const monthOf = (day: string) => day.slice(0, 7)
    const calendar = tokenCalendar([], 26, new Date(2026, 11, 28, 12))
    const labels = calendarMonths(calendar.weeks, monthOf)
    expect(labels.length).toBe(26)
    expect(labels[0]).toBe('2026-07')
    expect(labels.filter(Boolean)).toEqual(['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'])

    const boundary = tokenCalendar([], 26, new Date(2026, 11, 21, 12))
    const boundaryLabels = calendarMonths(boundary.weeks, monthOf)
    expect(boundaryLabels[0]).toBeNull()
    expect(boundaryLabels[1]).toBe('2026-07')
  })

  test('adapts week span, gap, and square cell size across desktop and narrow widths', () => {
    expect(calendarWeeks(0)).toBe(52)
    expect(calendarWeeks(930)).toBe(52)
    expect(calendarWeeks(480)).toBe(26)
    expect(calendarGap(930, 52)).toBe(3)
    expect(calendarGap(700, 52)).toBe(2)
    expect(calendarGap(480, 26)).toBe(3)
    expect(calendarCellSize(0, 52, 3)).toBe(14)
    expect(calendarCellSize(930, 52, 3)).toBe(14)
    expect(calendarCellSize(480, 26, 3)).toBe(15)
    expect(calendarCellSize(320, 26, 2)).toBe(10)
  })
})
