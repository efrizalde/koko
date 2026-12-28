// The Usage tab's Profile (#293): what you work on most, and a calendar of tokens by local day. Everything comes from
// `usage.summary` on this machine (pooled across your machines, each turn counted once by the machine that ran it).
// Unknown stays unknown: a project nobody named, or a day whose turns reported no usage, is never shown as zero.
import type { UsageRow } from '../../../../packages/koko-client/src/types.ts'
import { localDay } from './activeHours.ts'
import { amount } from './activity.ts'

export type Highlight = {
  /** Short category label ("Project", "Agent", "Model"). */
  title: string
  /** Full accessible label ("Most-worked project", "Top agent", "Top model"). */
  label: string
  /** The winner's name, or "Unknown project" when unnamed turns lead. */
  value: string
  /** Raw winning row key (e.g. provider id for ProviderMark and bar color). */
  winnerKey: string
  /** Rounded share of turns in the breakdown, 0 to 100. */
  share: number
  /** Winner's turns in the breakdown. */
  turns: number
  /** Total turns across the breakdown. */
  totalTurns: number
  /** "42% of 318 turns". */
  detail: string
  key: string
}

const shareOf = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0)
const turnsText = (n: number) => (n === 1 ? '1 turn' : `${n} turns`)

/** The row with the most turns. Turns are always counted, so "most worked" never depends on token telemetry. */
export function mostWorked(rows: readonly UsageRow[]): { row: UsageRow; turns: number } | null {
  let best: UsageRow | null = null
  const total = rows.reduce((sum, row) => sum + row.turns, 0)
  for (const row of rows) if (row.turns > 0 && (!best || row.turns > best.turns || (row.turns === best.turns && row.key < best.key))) best = row
  return best ? { row: best, turns: total } : null
}

/** One highlight per breakdown: project, agent and model, each by turns. Empty breakdowns are left out. */
export function highlights(input: { projects: readonly UsageRow[]; providers: readonly UsageRow[]; models: readonly UsageRow[] }, names: { provider: (key: string) => string }): Highlight[] {
  const out: Highlight[] = []
  const add = (key: string, title: string, label: string, rows: readonly UsageRow[], name: (key: string) => string) => {
    const top = mostWorked(rows)
    if (!top) return
    const pct = shareOf(top.row.turns, top.turns)
    out.push({
      key,
      title,
      label,
      value: name(top.row.key),
      winnerKey: top.row.key,
      share: pct,
      turns: top.row.turns,
      totalTurns: top.turns,
      detail: `${pct}% of ${turnsText(top.turns)}`,
    })
  }
  add('project', 'Project', 'Most-worked project', input.projects, (key) => (key === 'unknown' ? 'Unknown project' : key))
  add('provider', 'Agent', 'Top agent', input.providers, names.provider)
  add('model', 'Model', 'Top model', input.models, (key) => (key === '(default)' ? 'Default model' : key === 'unknown' ? 'Unknown model' : key))
  return out
}

export type DayCell = {
  /** `YYYY-MM-DD`, local. */
  day: string
  turns: number
  /** Input and output tokens of the turns that reported usage. */
  tokens: number
  /** Turns with no usage reported: the day is active, how much is unknown. */
  unmeasured: number
  /** After today: drawn empty, never counted. */
  future: boolean
}
export type Calendar = {
  /** Columns of seven days, Monday first, oldest week first. */
  weeks: DayCell[][]
  maxTokens: number
  /** Tokens over the calendar, from turns that reported usage. */
  tokens: number
  turns: number
  /** Turns in the calendar's days that reported no usage, plus turns whose day and hour weren't kept. */
  unknownTurns: number
  activeDays: number
  /** True when at least one day on the grid has only unmeasured turns (drawn as an outline). */
  hasOutlinedDays: boolean
}

/** `day_hour` rows (local) folded into local days over the last `weeks` weeks, ending with this week. */
export function tokenCalendar(dayHourRows: readonly UsageRow[], weeks: number, now = new Date()): Calendar {
  const byDay = new Map<string, { turns: number; tokens: number; unmeasured: number }>()
  let undated = 0
  for (const row of dayHourRows) {
    if (row.key === 'unknown') { undated += row.turns; continue }
    const day = row.key.slice(0, 10)
    const entry = byDay.get(day) ?? { turns: 0, tokens: 0, unmeasured: 0 }
    entry.turns += row.turns
    entry.unmeasured += Math.min(row.unmeasured_turns ?? 0, row.turns)
    entry.tokens += amount(row, 'tokens')
    byDay.set(day, entry)
  }
  const today = localDay(now)
  const monday = now.getDate() - ((now.getDay() + 6) % 7) - 7 * (weeks - 1)
  const columns: DayCell[][] = []
  let maxTokens = 0, tokens = 0, turns = 0, unknownTurns = undated, activeDays = 0, hasOutlinedDays = false
  for (let w = 0; w < weeks; w++) {
    const column: DayCell[] = []
    for (let d = 0; d < 7; d++) {
      const day = localDay(new Date(now.getFullYear(), now.getMonth(), monday + w * 7 + d, 12))
      const future = day > today
      const entry = future ? undefined : byDay.get(day)
      const cell: DayCell = { day, turns: entry?.turns ?? 0, tokens: entry?.tokens ?? 0, unmeasured: entry?.unmeasured ?? 0, future }
      if (cell.turns) activeDays++
      if (dayUnknown(cell)) hasOutlinedDays = true
      maxTokens = Math.max(maxTokens, cell.tokens)
      tokens += cell.tokens
      turns += cell.turns
      unknownTurns += cell.unmeasured
      column.push(cell)
    }
    columns.push(column)
  }
  return { weeks: columns, maxTokens, tokens, turns, unknownTurns, activeDays, hasOutlinedDays }
}

const defaultMonthLabel = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: 'short' })

/** Short month labels placed above the first week column where each month begins. Skips column 0 when column 1 already opens a new month so adjacent labels never collide. */
export function calendarMonths(weeks: readonly (readonly DayCell[])[], format: (day: string) => string = defaultMonthLabel): (string | null)[] {
  const labels: (string | null)[] = []
  for (let w = 0; w < weeks.length; w++) {
    const first = weeks[w]?.[0]?.day
    if (!first) { labels.push(null); continue }
    const month = first.slice(0, 7)
    if (w === 0) {
      const nextMonth = weeks[1]?.[0]?.day.slice(0, 7)
      labels.push(!nextMonth || nextMonth === month ? format(first) : null)
    } else {
      const prevMonth = weeks[w - 1]?.[0]?.day.slice(0, 7)
      labels.push(month !== prevMonth ? format(first) : null)
    }
  }
  return labels
}

/** Adaptive week span for the full-width daily heatmap: 52 weeks on desktop, 26 weeks on narrow panes. */
export const calendarWeeks = (gridWidth: number) => (gridWidth > 0 && gridWidth < 560 ? 26 : 52)

/** Gap between week columns, tightening slightly on narrow or dense grids. */
export const calendarGap = (gridWidth: number, weeks = 52) => (gridWidth > 0 && gridWidth / Math.max(1, weeks) < 16 ? 2 : 3)

/** Square cell height matching the laid-out width of each week column, clamped for legibility. */
export function calendarCellSize(gridWidth: number, weeks: number, gap: number): number {
  if (gridWidth <= 0 || weeks <= 0) return 14
  const raw = Math.floor((gridWidth - Math.max(0, weeks - 1) * gap) / weeks)
  return Math.max(10, Math.min(18, raw))
}

/** Fill strength 0-4, GitHub-style. 0 for no turns and for days whose usage is all unknown (drawn as an outline). */
export function dayLevel(cell: DayCell, maxTokens: number): 0 | 1 | 2 | 3 | 4 {
  if (!cell.turns || cell.tokens <= 0 || maxTokens <= 0) return 0
  const ratio = Math.sqrt(cell.tokens / maxTokens)
  return ratio > 0.75 ? 4 : ratio > 0.5 ? 3 : ratio > 0.25 ? 2 : 1
}

/** A day all of whose turns reported no usage: active, amount unknown. */
export const dayUnknown = (cell: DayCell) => cell.turns > 0 && cell.unmeasured >= cell.turns

/** Hover and screen reader words for one day. */
export function daySummary(cell: DayCell, label: string, tokenLabel: (n: number) => string): string {
  if (cell.future) return `${label}: not yet`
  if (!cell.turns) return `${label}: no turns`
  const turns = turnsText(cell.turns)
  if (dayUnknown(cell)) return `${label}: ${turns}, tokens unknown`
  return `${label}: ${turns}, ${tokenLabel(cell.tokens)} tokens${cell.unmeasured ? `, ${cell.unmeasured} without usage` : ''}`
}

/** The calendar's caption: totals, with unknown turns named instead of folded into the tokens. */
export function calendarCaption(calendar: Calendar, tokenLabel: (n: number) => string, weeks = calendar.weeks.length || 26): string {
  if (!calendar.turns && !calendar.unknownTurns) return `No turns in the last ${weeks} weeks`
  const days = calendar.activeDays === 1 ? '1 active day' : `${calendar.activeDays} active days`
  const unknown = calendar.unknownTurns ? ` · ${turnsText(calendar.unknownTurns)} with unknown usage` : ''
  return `${tokenLabel(calendar.tokens)} tokens · ${days}${unknown}`
}
