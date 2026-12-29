import type { UsageRow } from '../../../../packages/koko-client/src/types.ts'
import { amount } from './activity.ts'

/** One hour of one local day on the Active hours grid. */
export type HourCell = {
  /** `YYYY-MM-DDTHH` in the viewer's time, as the daemon keyed it. */
  key: string
  row?: UsageRow
  hour: number
  turns: number
  /** Total tokens including cache reads and writes of the turns that reported usage. */
  tokens: number
  /** Turns that reported no usage at all: the cell is active, but how much is unknown. */
  unmeasured: number
}
export type HourDay = { day: string; cells: HourCell[] }
export type HourGrid = { days: HourDay[]; maxTokens: number; busiestHour: number | null; unknownTurns: number }

/** Minutes east of UTC on this machine now (420 for UTC+7), for `utc_offset_minutes`. */
export function localOffsetMinutes(now = new Date()): number {
  return -now.getTimezoneOffset()
}

/** Calendar arithmetic keeps each Monday at local midnight across month, year and DST changes. */
export function localWeek(now: Date, weeksBack: number) {
  const monday = now.getDate() - (now.getDay() + 6) % 7 - 7 * weeksBack
  const start = new Date(now.getFullYear(), now.getMonth(), monday)
  const end = new Date(now.getFullYear(), now.getMonth(), monday + 6)
  return { start, end }
}

/** `YYYY-MM-DD` of a date in the viewer's time. */
export function localDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * The last `dayCount` local days, oldest first, each with 24 hour cells built from `day_hour` rows.
 * Rows keyed `unknown` (turns from machines that kept no hour) are counted apart, never spread over the grid.
 */
export function hourGrid(rows: readonly UsageRow[], dayCount: number, now = new Date()): HourGrid {
  const byKey = new Map(rows.map(row => [row.key, row]))
  const days: HourDay[] = []
  const totals = new Array<number>(24).fill(0)
  let maxTokens = 0
  for (let back = dayCount - 1; back >= 0; back--) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, 12)
    const day = localDay(date)
    const cells: HourCell[] = []
    for (let hour = 0; hour < 24; hour++) {
      const key = `${day}T${String(hour).padStart(2, '0')}`
      const row = byKey.get(key)
      const unmeasured = Math.min(row?.unmeasured_turns ?? 0, row?.turns ?? 0)
      const tokens = row ? amount(row, 'tokens') : 0
      maxTokens = Math.max(maxTokens, tokens)
      totals[hour]! += row?.turns ?? 0
      cells.push({ key, hour, row, turns: row?.turns ?? 0, tokens, unmeasured })
    }
    days.push({ day, cells })
  }
  const busiest = totals.reduce((best, turns, hour) => turns > (best === null ? 0 : totals[best]!) ? hour : best, null as number | null)
  const unknownTurns = byKey.get('unknown')?.turns ?? 0
  return { days, maxTokens, busiestHour: busiest, unknownTurns }
}

/** How strongly a cell is filled, 0–1. Active cells always show; cells whose usage is unknown get no fill (drawn as an outline). */
export function cellLevel(cell: HourCell, maxTokens: number): number {
  if (!cell.turns || cell.tokens === 0 || maxTokens <= 0) return 0
  return 0.18 + 0.82 * Math.sqrt(cell.tokens / maxTokens)
}

/** The words for a hovered cell: real figures, with unknown usage said as unknown. */
export function cellSummary(cell: HourCell, dayLabel: string, tokenLabel: (n: number) => string): string {
  const hour = `${String(cell.hour).padStart(2, '0')}:00`
  if (!cell.turns) return `${dayLabel}, ${hour}: no turns`
  const turns = `${cell.turns} ${cell.turns === 1 ? 'turn' : 'turns'}`
  if (cell.unmeasured >= cell.turns) return `${dayLabel}, ${hour}: ${turns}, usage unknown`
  const unknown = cell.unmeasured ? `, ${cell.unmeasured} without usage` : ''
  return `${dayLabel}, ${hour}: ${turns}, ${tokenLabel(cell.tokens)} tokens${unknown}`
}

/** The tokens column of a breakdown row: unknown when no turn in it reported usage. */
export function tokensText(row: UsageRow, tokenLabel: (n: number) => string): string {
  const unmeasured = row.unmeasured_turns ?? 0
  if (row.turns > 0 && unmeasured >= row.turns) return 'Unknown'
  return tokenLabel(amount(row, 'tokens'))
}
