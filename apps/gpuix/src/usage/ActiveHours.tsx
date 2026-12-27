import { useEffect, useMemo, useState } from 'react'

import type { UsageRow } from '../../../../packages/koko-client/src/types.ts'
import { tokens } from '@/lib/format'
import { popoverStyle, PopupLayer } from '../composer/Menu.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { DURATION, EASE } from '../motion/kit.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { Tip } from '../nav/overlay.tsx'
import { getClient } from '../state.ts'
import { T } from '../transcript/glyphs.ts'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { cellLevel, cellSummary, hourGrid, localDay, localOffsetMinutes, localWeek, type HourCell, type HourDay } from './activeHours.ts'
import { combine, inputTokens, missing } from './activity.ts'
import { dollars } from './ActivityChart.tsx'
import { column, row } from './controls.tsx'
import { A } from '../motion/actionGlyphs.ts'

const HOURS = [0, 6, 12, 18] as const
const dayName = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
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
function HourRow({ day, max }: { day: HourDay; max: number }) {
  const t = useTheme()
  const palette = GREENS[t.variant]
  const [active, setActive] = useState<number | null>(null)
  const date = dayName(day.day)
  return <div style={{ ...row, gap: 2, height: 16 }}>
    <div style={{ width: 52, flexShrink: 0 }}><Label color={t.textSecondary} size={10}>{date}</Label></div>
    {day.cells.map(cell => {
      const level = Math.ceil(cellLevel(cell, max) * 4)
      const color = palette[level]
      const shown = active === cell.hour
      return <div key={cell.key} testId={`usage-hour-${day.day}-${cell.hour}`} aria-label={cellSummary(cell, date, tokens)}
        onMouseEnter={() => setActive(cell.hour)} onMouseLeave={() => setActive(current => current === cell.hour ? null : current)}
        style={{ position: 'relative', flexGrow: 1, flexBasis: 0, minWidth: 0, height: 16, borderRadius: 2, backgroundColor: color,
          ...(shown ? { borderWidth: 1, borderColor: t.text } : cell.unmeasured && !level ? { borderWidth: 1, borderColor: t.textSecondary } : {}) }}>
        {shown && <HourTip cell={cell} date={date} color={color} />}
      </div>
    })}
  </div>
}

const weekLabel = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' })

/** The summary RPC has a lower bound only. Expand the cached window in four-week chunks
 * when navigating back; moving forward and changing chart periods require no extra hour query. */
export function ActiveHours({ provider, now, revision }: { provider: string; now: number; revision: number }) {
  const t = useTheme()
  const [page, setPage] = useState({ back: 0, oldest: 3, direction: 0 })
  const [snapshot, setSnapshot] = useState<{ since: string; rows: UsageRow[] } | null>(null)
  const [failed, setFailed] = useState(false)
  const date = useMemo(() => new Date(now), [now])
  const since = useMemo(() => localWeek(date, page.oldest).start.toISOString(), [date, page.oldest])
  const offset = localOffsetMinutes(date)
  useEffect(() => {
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
  }, [since, offset, revision])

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
  const busiest = grid?.busiestHour
  const range = weekLabel.formatRange(start, end)
  const unavailable = failed && !grid
  return <div testId="usage-hours" style={{ ...column, gap: 10 }}>
    <div style={{ ...row, justifyContent: 'space-between', flexWrap: 'wrap' }}>
      <div style={row}>
        <Label color={t.text} size={14} weight={600}>Active hours</Label>
        <Label color={t.textSecondary} size={12}>{busiest == null ? 'Local time' : `Busiest around ${String(busiest).padStart(2, '0')}:00 · Local time`}</Label>
      </div>
      <div style={{ ...row, gap: 4 }}>
        <Tip label="Previous week" size={24}><IconButton testId="usage-week-prev" icon={A.previousWeek} label="Previous week" size="sm" onClick={() => move(-1)} /></Tip>
        <Label color={t.text} weight={500} size={12} style={{ width: 178, textAlign: 'center' }}>{range}</Label>
        <Tip label={page.back ? 'Next week' : 'Next week · Current week reached'} size={24}><IconButton testId="usage-week-next" icon={A.nextWeek} label="Next week" size="sm" disabled={!page.back} onClick={() => move(1)} /></Tip>
      </div>
    </div>
    <div style={{ ...column, gap: 2, marginTop: 6 }}>
      {grid ? <div key={localDay(start)} style={{ ...column, gap: 2 }}
        paintTransform={PATCHED_NATIVE && !REDUCED_MOTION && page.direction ? {
          initial: { translateX: page.direction * 24 }, animate: { translateX: 0 },
          transition: { duration: DURATION.fast, ease: [...EASE.smoothOut] },
        } : undefined}>
        {grid.days.map(day => <HourRow key={day.day} day={day} max={grid.maxTokens} />)}
      </div> : unavailable ? <div role="alert" style={{ ...row, height: 124, justifyContent: 'center' }}>
        <Label color={t.textSecondary} size={12}>Could not load hourly usage. Refresh to try again.</Label>
      </div> : <Skeleton height={124} />}
      <div style={{ ...row, gap: 2 }}>
        <div style={{ width: 52, flexShrink: 0 }} />
        {Array.from({ length: 24 }, (_, hour) => <div key={hour} style={{ flexGrow: 1, flexBasis: 0, minWidth: 0 }}>{(HOURS as readonly number[]).includes(hour) && <Label color={t.textSecondary} size={10}>{String(hour).padStart(2, '0')}</Label>}</div>)}
      </div>
    </div>
    <div style={{ ...row, justifyContent: 'flex-end', gap: 5 }}>
      <Label color={t.textSecondary} size={11}>Fewer tokens</Label>
      {GREENS[t.variant].map(color => <div key={color} style={{ width: 11, height: 11, borderRadius: 2, backgroundColor: color }} />)}
      <Label color={t.textSecondary} size={11}>More</Label>
    </div>
    {!!grid?.unknownTurns && <Label color={t.textSecondary} size={12}>Some older turns have no recorded hour and cannot be placed on the grid.</Label>}
    {failed && grid && <Label color={t.warning} size={12}>Showing the last loaded hours. Refresh to try again.</Label>}
  </div>
}
