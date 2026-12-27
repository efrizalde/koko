import { describe, expect, test } from 'bun:test'
import type { UsageRow } from '../../../../packages/koko-client/src/types.ts'
import { calendarCaption, dayLevel, daySummary, dayUnknown, highlights, mostWorked, tokenCalendar } from './profile.ts'

const usage = (input: number, output: number) => ({ input_tokens: input, output_tokens: output, cache_read_tokens: 0, cache_write_tokens: 0 })
const row = (key: string, turns: number, tokens = 0, unmeasured = 0): UsageRow => ({ key, turns, unmeasured_turns: unmeasured, usage: usage(tokens, 0), cost_usd: 0 }) as unknown as UsageRow
const tokens = (n: number) => `${n}`

describe('highlights', () => {
  test('most worked is by turns, so unknown tokens never decide it', () => {
    expect(mostWorked([row('api', 3, 10), row('web', 5, 0, 5)])?.row.key).toBe('web')
    expect(mostWorked([])).toBeNull()
  })

  test('each breakdown names its leader with its share of turns, and unknown keys say so', () => {
    const out = highlights({
      projects: [row('unknown', 6), row('api', 4)],
      providers: [row('codex', 1), row('claude-code', 9)],
      models: [],
    }, { provider: (key) => key.toUpperCase() })
    expect(out.map((h) => [h.title, h.value, h.detail])).toEqual([
      ['Most-worked project', 'Unknown project', '60% of 10 turns'],
      ['Top agent', 'CLAUDE-CODE', '90% of 10 turns'],
    ])
  })
})

describe('token calendar', () => {
  const now = new Date(2026, 11, 27, 15) // Sunday 27 December 2026
  test('folds local hours into days, Monday first, and leaves future days empty', () => {
    const calendar = tokenCalendar([row('2026-12-21T09', 2, 100), row('2026-12-21T22', 1, 50), row('2026-12-27T08', 1, 0, 1), row('unknown', 4)], 2, now)
    expect(calendar.weeks.length).toBe(2)
    expect(calendar.weeks[0]![0]!.day).toBe('2026-12-14')
    const monday = calendar.weeks[1]![0]!
    expect([monday.day, monday.turns, monday.tokens]).toEqual(['2026-12-21', 3, 150])
    const sunday = calendar.weeks[1]![6]!
    expect(dayUnknown(sunday)).toBe(true)
    expect(calendar).toMatchObject({ tokens: 150, turns: 4, unknownTurns: 5, activeDays: 2, maxTokens: 150 })
    expect(calendarCaption(calendar, tokens)).toBe('150 tokens · 2 active days · 5 turns with unknown usage')
  })

  test('a week that runs past today marks the rest as not yet', () => {
    const wednesday = new Date(2026, 11, 23, 9)
    const calendar = tokenCalendar([], 1, wednesday)
    expect(calendar.weeks[0]!.map((cell) => cell.future)).toEqual([false, false, false, true, true, true, true])
    expect(calendarCaption(calendar, tokens)).toBe('No turns in the last 26 weeks')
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
})
