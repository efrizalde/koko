import { expect, test } from 'bun:test'

import type { UsageRow } from '../../../../packages/koko-client/src/types.ts'
import { cellLevel, cellSummary, hourGrid, localDay, localWeek, tokensText } from './activeHours.ts'

const row = (key: string, turns: number, input: number, output: number, unmeasured = 0): UsageRow => ({
  key,
  turns,
  unmeasured_turns: unmeasured,
  usage: { input_tokens: input, output_tokens: output, cache_read_tokens: 0, cache_write_tokens: 0 },
  cost_usd: 0,
})
const now = new Date(2026, 11, 12, 15, 0)
const today = localDay(now)
const yesterday = localDay(new Date(2026, 11, 11, 12))

test('the grid has one row per local day, oldest first, with 24 hours each', () => {
  const grid = hourGrid([], 7, now)
  expect(grid.days.length).toBe(7)
  expect(grid.days.at(-1)!.day).toBe(today)
  expect(grid.days.every(day => day.cells.length === 24)).toBe(true)
  expect(grid.busiestHour).toBeNull()
})

test('Sunday belongs to the same Monday–Sunday week, including across New Year', () => {
  const sunday = new Date(2027, 0, 3, 23, 59)
  expect(localWeek(sunday, 0)).toEqual({ start: new Date(2026, 11, 28), end: new Date(2027, 0, 3) })
  expect(localWeek(new Date(2027, 0, 4), 1)).toEqual(localWeek(sunday, 0))
})

test('paging changes the visible turns and peak without spilling adjacent weeks into the grid', () => {
  const rows = [row('2026-12-06T23', 2, 100, 0), row('2026-12-07T00', 3, 10, 5)]
  const current = hourGrid(rows, 7, localWeek(now, 0).end)
  expect(current.days[0].cells[0].tokens).toBe(15)
  expect(current.maxTokens).toBe(15)
  expect(current.busiestHour).toBe(0)
  const prior = hourGrid(rows, 7, localWeek(now, 1).end)
  expect(prior.days[6].cells[23].tokens).toBe(100)
  expect(prior.busiestHour).toBe(23)
})

test('cells take their day-hour rows and the busiest hour counts turns', () => {
  const grid = hourGrid([row(`${today}T09`, 3, 100, 50), row(`${yesterday}T09`, 2, 10, 5), row(`${today}T22`, 4, 1, 1)], 2, now)
  const nine = grid.days[1]!.cells[9]!
  expect([nine.turns, nine.tokens]).toEqual([3, 150])
  expect(grid.maxTokens).toBe(150)
  expect(grid.busiestHour).toBe(9)
})

test('hours that are not known are counted apart, not placed on the grid', () => {
  const grid = hourGrid([row('unknown', 5, 10, 10)], 3, now)
  expect(grid.unknownTurns).toBe(5)
  expect(grid.days.flatMap(day => day.cells).every(cell => cell.turns === 0)).toBe(true)
})

test('an hour whose turns reported no usage is active but unfilled, and says unknown', () => {
  const grid = hourGrid([row(`${today}T10`, 2, 0, 0, 2), row(`${today}T11`, 3, 40, 0, 1)], 1, now)
  const silent = grid.days[0]!.cells[10]!
  expect(cellLevel(silent, grid.maxTokens)).toBe(0)
  expect(cellSummary(silent, 'Dec 12', String)).toBe('Dec 12, 10:00: 2 turns, usage unknown')
  const partly = grid.days[0]!.cells[11]!
  expect(cellLevel(partly, grid.maxTokens)).toBe(1)
  expect(cellSummary(partly, 'Dec 12', String)).toBe('Dec 12, 11:00: 3 turns, 40 tokens, 1 without usage')
})

test('a breakdown row reads unknown only when none of its turns reported usage', () => {
  expect(tokensText(row('cursor', 4, 0, 0, 4), String)).toBe('Unknown')
  expect(tokensText(row('claude_code', 4, 10, 5, 1), String)).toBe('15')
  expect(tokensText(row('codex', 0, 0, 0), String)).toBe('0')
})
