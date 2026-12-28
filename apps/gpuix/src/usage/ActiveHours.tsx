// Unified bottom Activity heatmap on Usage: switch between weekly `By hour` (7x24 local hours) and full-width
// `By day` (52 weeks on desktop, 26 weeks on narrow panes) in one compact footprint.
import { useEffect, useMemo, useState } from 'react'

import type { UsageRow } from '../../../../packages/koko-client/src/types.ts'
import { tokens } from '@/lib/format'
import { popoverStyle, PopupLayer } from '../composer/Menu.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { DURATION, EASE } from '../motion/kit.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { Tip } from '../nav/overlay.tsx'
import { load, save as savePreference } from '../pulls/persist.ts'
import { getClient } from '../state.ts'
import { ink, Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { cellLevel, cellSummary, hourGrid, localDay, localOffsetMinutes, localWeek, type HourCell, type HourDay } from './activeHours.ts'
import { combine, inputTokens, missing } from './activity.ts'
import { dollars } from './ActivityChart.tsx'
import { column, row } from './controls.tsx'
import { calendarCaption, calendarCellSize, calendarGap, calendarMonths, calendarWeeks, dayLevel, daySummary, dayUnknown, tokenCalendar, type Calendar, type DayCell } from './profile.ts'
import { useBoxWidth } from './useBoxWidth.ts'
import { A } from '../motion/actionGlyphs.ts'

const HOURS = [0, 6, 12, 18] as const
const MAX_WEEKS = 52
const WEEKDAY_COL = 30
const WEEKDAYS = ['Mon', '', 'Wed', '', 'Fri', '', '']
const VIEWS = [{ value: 'hours', label: 'By hour' }, { value: 'days', label: 'By day' }] as const
type ActivityView = typeof VIEWS[number]['value']
const storedView = load('usage.activity-view', null)
const defaultView: ActivityView = storedView === 'days' ? 'days' : 'hours'

const shortDate = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
const weekdayDate = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
export const GREENS = {
  dark: ['#20252C', '#0E4429', '#006D32', '#26A641', '#39D353'],
  light: ['#EBEDF0', '#9BE9A8', '#40C463', '#30A14E', '#216E39'],
}

function HourTip({ cell, date, color }: { cell: HourCell; date: string; color: string }) {
  const t = useTheme()
  const r = cell.row
  const start = String(cell.hour).padStart(2, '0')
  const end = String((cell.hour + 1) % 24).padStart(2, '0')
  const detail = (label: string, value: string) => <div style={{ ...row, justifyContent: 'space-between' }}>
    <Label color={t.textSecondary} size={12}>{label}</Label>
    <Label color={t.text} size={12} weight={500}>{value}</Label>
  </div>
  return <PopupLayer kind="tooltip" testId="usage-hour-tip" side="top" sideOffset={6} align={cell.hour < 12 ? 'start' : 'end'} occlude={false}
    style={{ ...popoverStyle(t), ...column, gap: 6, width: 212, padding: 12, borderRadius: 10, pointerEvents: 'none' }}>
    <div style={{ ...row, gap: 7 }}>
      <div style={{ width: 9, height: 9, borderRadius: 2, backgroundColor: color }} />
      <Label color={t.text} weight={600} size={12}>{`${date} · ${start}:00–${end}:00`}</Label>
    </div>
    {!r || !cell.turns ? <Label color={t.textSecondary} size={12}>No turns</Label> : <>
      {detail('Turns', cell.turns.toLocaleString())}
      {detail('Tokens', missing(r, 'tokens') ? 'Unknown' : cell.tokens.toLocaleString())}
      {!missing(r, 'tokens') && <>
        {detail('Input / output', `${tokens(inputTokens(r))} / ${tokens(r.usage.output_tokens)}`)}
        {detail('Cached', tokens(r.usage.cache_read_tokens))}
      </>}
      {detail('Cost', missing(r, 'cost') ? 'Unknown' : `${r.cost_estimated ? '≈' : ''}${dollars(r.cost_usd)}${r.unpriced ? '+' : ''}`)}
      {cell.unmeasured > 0 && <Label color={t.warning} size={11}>{`${cell.unmeasured} without usage`}</Label>}
    </>}
  </PopupLayer>
}

// Keep pointer updates local to one row.
function HourRow({ day, max, palette }: { day: HourDay; max: number; palette: readonly string[] }) {
  const t = useTheme()
  const [active, setActive] = useState<number | null>(null)
  const date = shortDate(day.day)
  return <div style={{ ...row, gap: 2, height: 16 }}>
    <div style={{ width: 52, flexShrink: 0 }}><Label color={t.textSecondary} size={10}>{date}</Label></div>
    {day.cells.map(cell => {
      const level = Math.ceil(cellLevel(cell, max) * 4)
      const color = palette[level]!
      const shown = active === cell.hour
      return <div key={cell.key} testId={`usage-hour-${day.day}-${cell.hour}`} aria-label={cellSummary(cell, date, tokens)}
        onMouseEnter={() => setActive(cell.hour)} onMouseLeave={() => setActive(current => current === cell.hour ? null : current)}
        style={{ position: 'relative', flexGrow: 1, flexBasis: 0, minWidth: 0, height: 16, borderRadius: 2, backgroundColor: color,
          ...(shown ? { borderWidth: 1, borderColor: t.text } : cell.unmeasured && !level ? { borderWidth: 1, borderColor: ink(t, 0.42) } : {}) }}>
        {shown && <HourTip cell={cell} date={date} color={color} />}
      </div>
    })}
  </div>
}

function DayTip({ cell, weekIndex, totalWeeks, color, outlined }: { cell: DayCell; weekIndex: number; totalWeeks: number; color: string; outlined: boolean }) {
  const t = useTheme()
  const detail = (label: string, value: string) => <div style={{ ...row, justifyContent: 'space-between' }}>
    <Label color={t.textSecondary} size={12}>{label}</Label>
    <Label color={t.text} size={12} weight={500}>{value}</Label>
  </div>
  return <PopupLayer kind="tooltip" testId="usage-day-tip" side="top" sideOffset={6} align={weekIndex < totalWeeks / 2 ? 'start' : 'end'} occlude={false}
    style={{ ...popoverStyle(t), ...column, gap: 6, width: 204, padding: 12, borderRadius: 10, pointerEvents: 'none' }}>
    <div style={{ ...row, gap: 7 }}>
      <div style={{ width: 9, height: 9, borderRadius: 2, backgroundColor: outlined ? 'transparent' : color, ...(outlined ? { borderWidth: 1, borderColor: ink(t, 0.45) } : {}) }} />
      <Label color={t.text} weight={600} size={12}>{weekdayDate(cell.day)}</Label>
    </div>
    {!cell.turns ? <Label color={t.textSecondary} size={12}>No turns</Label> : <>
      {detail('Turns', cell.turns.toLocaleString())}
      {detail('Tokens', outlined ? 'Unknown' : tokens(cell.tokens))}
      {outlined
        ? <Label color={t.warning} size={11}>Turns reported no usage</Label>
        : cell.unmeasured > 0 && <Label color={t.warning} size={11}>{`${cell.unmeasured.toLocaleString()} without usage`}</Label>}
    </>}
  </PopupLayer>
}

// Keep pointer updates local to one weekday row.
function DayRow({ dayIndex, label, weeks, maxTokens, cellSize, gridWidth, gap, palette }: {
  dayIndex: number
  label: string
  weeks: readonly (readonly DayCell[])[]
  maxTokens: number
  cellSize: number
  gridWidth: number
  gap: number
  palette: readonly string[]
}) {
  const t = useTheme()
  const [hoveredWeek, setHoveredWeek] = useState<number | null>(null)
  const sized = gridWidth > 0
  return <div style={{ ...row, gap: 0, height: cellSize }}>
    <div style={{ width: WEEKDAY_COL, flexShrink: 0 }}><Label color={t.textSecondary} size={9}>{label}</Label></div>
    <div style={sized
      ? { ...row, width: gridWidth, flexShrink: 0, gap: 0, justifyContent: 'space-between', height: cellSize }
      : { ...row, flexGrow: 1, flexBasis: 0, minWidth: 0, gap, height: cellSize }}>
      {weeks.map((week, weekIndex) => {
        const cell = week[dayIndex]!
        const level = dayLevel(cell, maxTokens)
        const unknown = dayUnknown(cell)
        const color = palette[level]!
        const shown = !cell.future && hoveredWeek === weekIndex
        return <div key={cell.day} testId={`usage-day-${cell.day}`} aria-label={daySummary(cell, weekdayDate(cell.day), tokens)}
          onMouseEnter={() => { if (!cell.future) setHoveredWeek(weekIndex) }}
          onMouseLeave={() => setHoveredWeek(current => current === weekIndex ? null : current)}
          style={{
            position: 'relative',
            ...(sized ? { width: cellSize, flexShrink: 0 } : { flexGrow: 1, flexBasis: 0, minWidth: 0 }),
            height: cellSize,
            borderRadius: 2,
            backgroundColor: cell.future || unknown ? 'transparent' : color,
            ...(shown ? { borderWidth: 1, borderColor: t.text } : unknown ? { borderWidth: 1, borderColor: ink(t, 0.42) } : {}),
          }}>
          {shown && <DayTip cell={cell} weekIndex={weekIndex} totalWeeks={weeks.length} color={color} outlined={unknown} />}
        </div>
      })}
    </div>
  </div>
}

function DailyCalendar({ calendar, gridWidth, palette }: { calendar: Calendar; gridWidth: number; palette: readonly string[] }) {
  const t = useTheme()
  const weeks = calendar.weeks.length
  const gap = calendarGap(gridWidth, weeks)
  const cellSize = calendarCellSize(gridWidth, weeks, gap)
  const rowGap = gridWidth > 0 && weeks > 1 ? Math.min(4, Math.max(gap, Math.round((gridWidth - weeks * cellSize) / (weeks - 1)))) : gap
  const months = useMemo(() => calendarMonths(calendar.weeks), [calendar.weeks])

  return <div style={{ ...column, gap: 5 }}>
    <div style={{ position: 'relative', height: 14, marginLeft: WEEKDAY_COL }}>
      {gridWidth > 0 && weeks > 1 && months.map((label, w) => {
        if (!label) return null
        const left = Math.round(w * (gridWidth - cellSize) / (weeks - 1))
        if (left > gridWidth - 22) return null
        return <div key={w} style={{ position: 'absolute', left, top: 0 }}><Label color={t.textSecondary} size={10}>{label}</Label></div>
      })}
    </div>
    <div testId="usage-calendar" style={{ ...column, gap: rowGap }}>
      {WEEKDAYS.map((label, dayIndex) => <DayRow key={dayIndex} dayIndex={dayIndex} label={label} weeks={calendar.weeks} maxTokens={calendar.maxTokens} cellSize={cellSize} gridWidth={gridWidth} gap={gap} palette={palette} />)}
    </div>
  </div>
}

const weekLabel = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' })

/** The summary RPC has a lower bound only. Expand the cached window in four-week chunks
 * when navigating back; moving forward and changing chart periods require no extra hour query.
 * The `By day` view loads lazily on first open and shares the same bottom heatmap footprint. */
export function ActiveHours({ provider, now, revision }: { provider: string; now: number; revision: number }) {
  const t = useTheme()
  const light = t.variant === 'light'
  const [boxRef, boxWidth] = useBoxWidth()
  const [view, setView] = useState<ActivityView>(defaultView)
  const [page, setPage] = useState({ back: 0, oldest: 3, direction: 0 })
  const [snapshot, setSnapshot] = useState<{ since: string; rows: UsageRow[] } | null>(null)
  const [failed, setFailed] = useState(false)
  const [daily, setDaily] = useState<{ since: string; rows: UsageRow[] } | null>(null)
  const [dailyFailed, setDailyFailed] = useState(false)

  const changeView = (next: ActivityView) => {
    setView(next)
    try { savePreference('usage.activity-view', next) } catch { /* the choice still holds for this run */ }
  }

  const date = useMemo(() => new Date(now), [now])
  const offset = localOffsetMinutes(date)
  const since = useMemo(() => localWeek(date, page.oldest).start.toISOString(), [date, page.oldest])
  const dailySince = useMemo(() => localWeek(date, MAX_WEEKS - 1).start.toISOString(), [date])

  useEffect(() => {
    if (view !== 'hours') return
    const client = getClient()
    if (!client) return
    let canceled = false
    setFailed(false)
    void client.call('usage.summary', {
      group_by: 'day_hour', pooled: true, split_by_provider: true, api_equivalent: true,
      since, utc_offset_minutes: offset,
    }).then(result => {
      if (!canceled) setSnapshot({ since, rows: result.rows })
    }, () => { if (!canceled) setFailed(true) })
    return () => { canceled = true }
  }, [view, since, offset, revision])

  useEffect(() => {
    if (view !== 'days') return
    const client = getClient()
    if (!client) return
    let canceled = false
    setDailyFailed(false)
    void client.call('usage.summary', {
      group_by: 'day_hour', pooled: true, split_by_provider: true, api_equivalent: true,
      since: dailySince, utc_offset_minutes: offset,
    }).then(result => {
      if (!canceled) setDaily({ since: dailySince, rows: result.rows })
    }, () => { if (!canceled) setDailyFailed(true) })
    return () => { canceled = true }
  }, [view, dailySince, offset, revision])

  const move = (direction: number) => setPage(p => {
    const back = Math.max(0, p.back - direction)
    return { back, direction, oldest: back > p.oldest ? back + 3 : p.oldest }
  })
  const { start, end } = useMemo(() => localWeek(date, page.back), [date, page.back])
  const grid = useMemo(() => {
    if (!snapshot || snapshot.since > start.toISOString()) return null
    const first = localDay(start), after = `${localDay(end)}T24`
    const rows = snapshot.rows.filter(r => r.key === 'unknown' || (r.key >= first && r.key < after))
    return hourGrid(combine(rows, provider), 7, end)
  }, [snapshot, provider, start, end])

  const gridWidth = Math.max(0, Math.round(boxWidth) - WEEKDAY_COL)
  const visibleWeeks = calendarWeeks(gridWidth)
  const calendar = useMemo(() => daily ? tokenCalendar(combine(daily.rows, provider), visibleWeeks, date) : null, [daily, provider, visibleWeeks, date])

  const emptyColor = ink(t, light ? 0.065 : 0.06)
  const palette = useMemo(() => [emptyColor, ...GREENS[t.variant].slice(1)], [emptyColor, t.variant])
  const busiest = grid?.busiestHour
  const range = weekLabel.formatRange(start, end)
  const hoursUnavailable = failed && !grid
  const daysUnavailable = dailyFailed && !calendar

  return <div ref={boxRef} testId="usage-hours" style={{ ...column, gap: 10 }}>
    <div style={{ ...row, justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
      <div style={{ ...row, gap: 8, flexWrap: 'wrap' }}>
        <Label color={t.text} size={14} weight={600}>Activity</Label>
        {view === 'hours'
          ? <Label color={t.textSecondary} size={12}>{busiest == null ? 'Local time' : `Busiest around ${String(busiest).padStart(2, '0')}:00 · Local time`}</Label>
          : <Label color={t.textSecondary} size={12}>{`Last ${visibleWeeks} weeks · Local time`}</Label>}
      </div>
      <div style={{ ...row, gap: 12, flexWrap: 'wrap' }}>
        {view === 'hours' ? <div style={{ ...row, gap: 4 }}>
          <Tip label="Previous week" size={24}><IconButton testId="usage-week-prev" icon={A.previousWeek} label="Previous week" size="sm" onClick={() => move(-1)} /></Tip>
          <Label color={t.text} weight={500} size={12} style={{ width: 178, textAlign: 'center' }}>{range}</Label>
          <Tip label={page.back ? 'Next week' : 'Next week · Current week reached'} size={24}><IconButton testId="usage-week-next" icon={A.nextWeek} label="Next week" size="sm" disabled={!page.back} onClick={() => move(1)} /></Tip>
        </div> : calendar && (!calendar.turns && !calendar.unknownTurns
          ? <Label color={t.textSecondary} size={12}>{calendarCaption(calendar, tokens, visibleWeeks)}</Label>
          : <div style={{ ...row, gap: 5, flexWrap: 'wrap' }}>
            <Label color={t.text} size={12} weight={600}>{tokens(calendar.tokens)}</Label>
            <Label color={t.textSecondary} size={12}>{`tokens · ${calendar.activeDays === 1 ? '1 active day' : `${calendar.activeDays} active days`}`}</Label>
            {calendar.unknownTurns > 0 && <Label color={t.warning} size={12}>{`· ${calendar.unknownTurns.toLocaleString()} unmeasured`}</Label>}
          </div>)}
        <Segmented size="sm" aria-label="Activity view" testId="usage-activity-view" value={view} options={VIEWS} onChange={v => changeView(v as ActivityView)} />
      </div>
    </div>

    {view === 'hours' ? <div style={{ ...column, gap: 2, marginTop: 4 }}>
      {grid ? <div key={localDay(start)} style={{ ...column, gap: 2 }}
        paintTransform={PATCHED_NATIVE && !REDUCED_MOTION && page.direction ? {
          initial: { translateX: page.direction * 24 }, animate: { translateX: 0 },
          transition: { duration: DURATION.fast, ease: [...EASE.smoothOut] },
        } : undefined}>
        {grid.days.map(day => <HourRow key={day.day} day={day} max={grid.maxTokens} palette={palette} />)}
      </div> : hoursUnavailable ? <div role="alert" style={{ ...row, height: 124, justifyContent: 'center' }}>
        <Label color={t.textSecondary} size={12}>Could not load hourly usage. Refresh to try again.</Label>
      </div> : <Skeleton height={124} />}
      <div style={{ ...row, gap: 2 }}>
        <div style={{ width: 52, flexShrink: 0 }} />
        {Array.from({ length: 24 }, (_, hour) => <div key={hour} style={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }}>{(HOURS as readonly number[]).includes(hour) && <Label color={t.textSecondary} size={10}>{String(hour).padStart(2, '0')}</Label>}</div>)}
      </div>
    </div> : <div style={{ ...column, marginTop: 4 }}>
      {calendar ? <DailyCalendar calendar={calendar} gridWidth={gridWidth} palette={palette} />
        : daysUnavailable ? <div role="alert" style={{ ...row, height: 136, justifyContent: 'center' }}>
          <Label color={t.textSecondary} size={12}>Could not load daily usage. Refresh to try again.</Label>
        </div> : <Skeleton height={136} />}
    </div>}

    <div style={{ ...row, justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
      {view === 'days' && calendar?.hasOutlinedDays ? <div style={{ ...row, gap: 6, paddingLeft: WEEKDAY_COL }}>
        <div style={{ width: 10, height: 10, borderRadius: 2, borderWidth: 1, borderColor: ink(t, 0.42) }} />
        <Label color={t.textSecondary} size={11}>Unmeasured day</Label>
      </div> : <div />}
      <div style={{ ...row, gap: 4 }}>
        <Label color={t.textSecondary} size={11}>Less</Label>
        {palette.map((color, i) => <div key={i} style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: color }} />)}
        <Label color={t.textSecondary} size={11}>More</Label>
      </div>
    </div>

    {view === 'hours' && !!grid?.unknownTurns && <Label color={t.textSecondary} size={12}>Some older turns have no recorded hour and cannot be placed on the grid.</Label>}
    {view === 'hours' && failed && grid && <Label color={t.warning} size={12}>Showing the last loaded hours. Refresh to try again.</Label>}
    {view === 'days' && dailyFailed && calendar && <Label color={t.warning} size={12}>Showing the last loaded daily usage. Refresh to try again.</Label>}
  </div>
}
