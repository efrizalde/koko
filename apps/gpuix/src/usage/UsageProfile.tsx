// Usage → Profile (#293): the project, agent and model you work with most in the chosen period, and a 26-week
// calendar of tokens by local day. Read from `usage.summary` only: nothing new is recorded and nothing leaves the
// machine. Days whose turns reported no usage are outlined, never filled as zero.
import { useEffect, useMemo, useState } from 'react'
import type { UsageRow } from '../../../../packages/koko-client/src/types.ts'
import { tokens } from '@/lib/format'
import { Skeleton } from '../kit/Skeleton.tsx'
import { getClient } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { GREENS } from './ActiveHours.tsx'
import { localOffsetMinutes, localWeek } from './activeHours.ts'
import { combine, rangeStart, type Period } from './activity.ts'
import { column, row } from './controls.tsx'
import { calendarCaption, dayLevel, daySummary, dayUnknown, highlights, tokenCalendar, type DayCell } from './profile.ts'

const WEEKS = 26
const CELL = 11
const dayName = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
const WEEKDAYS = ['Mon', '', 'Wed', '', 'Fri', '', '']

export function UsageProfile({ period, provider, now, revision, providerName }: { period: Period; provider: string; now: number; revision: number; providerName: (key: string) => string }) {
  const t = useTheme()
  const [breakdowns, setBreakdowns] = useState<{ period: Period; projects: UsageRow[]; models: UsageRow[] } | null>(null)
  const [days, setDays] = useState<UsageRow[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [hovered, setHovered] = useState<DayCell | null>(null)
  const date = useMemo(() => new Date(now), [now])
  const offset = localOffsetMinutes(date)
  const calendarSince = useMemo(() => localWeek(date, WEEKS - 1).start.toISOString(), [date])

  useEffect(() => {
    const client = getClient()
    if (!client) return
    let canceled = false
    const params = { since: rangeStart(period, now), pooled: true, split_by_provider: true, api_equivalent: true }
    void Promise.all([
      client.call('usage.summary', { ...params, group_by: 'project' }),
      client.call('usage.summary', { ...params, group_by: 'model' }),
    ]).then(([projects, models]) => {
      if (!canceled) { setBreakdowns({ period, projects: projects.rows, models: models.rows }); setFailed(false) }
    }, () => { if (!canceled) setFailed(true) })
    return () => { canceled = true }
  }, [period, now, revision])

  useEffect(() => {
    const client = getClient()
    if (!client) return
    let canceled = false
    void client.call('usage.summary', { group_by: 'day_hour', pooled: true, split_by_provider: true, api_equivalent: true, since: calendarSince, utc_offset_minutes: offset })
      .then(result => { if (!canceled) setDays(result.rows) }, () => { if (!canceled) setFailed(true) })
    return () => { canceled = true }
  }, [calendarSince, offset, revision])

  const tiles = useMemo(() => breakdowns && highlights({
    projects: combine(breakdowns.projects, provider),
    providers: combine(breakdowns.models, '', r => r.provider ?? 'unknown').filter(r => !provider || r.key === provider),
    models: combine(breakdowns.models, provider),
  }, { provider: providerName }), [breakdowns, provider, providerName])
  const calendar = useMemo(() => days && tokenCalendar(combine(days, provider), WEEKS, date), [days, provider, date])
  const palette = GREENS[t.variant]

  return <div testId="usage-profile" style={{ ...column, gap: 14 }}>
    <div style={{ ...row, gap: 12, flexWrap: 'wrap', alignItems: 'stretch' }}>
      {tiles ? tiles.map(tile => <div key={tile.key} testId={`usage-highlight-${tile.key}`} role="group" aria-label={`${tile.title}: ${tile.value}, ${tile.detail}`}
        style={{ ...column, gap: 3, minWidth: 160, flexGrow: 1, flexBasis: 0, paddingLeft: 14, paddingRight: 14, paddingTop: 10, paddingBottom: 10, borderRadius: 10, borderWidth: 1, borderColor: t.border }}>
        <Label color={t.textSecondary} size={11}>{tile.title}</Label>
        <Label color={t.text} size={14} weight={600} truncate>{tile.value}</Label>
        <Label color={t.textSecondary} size={11}>{tile.detail}</Label>
      </div>) : failed ? null : <Skeleton height={64} />}
    </div>
    <div style={{ ...column, gap: 8 }}>
      <div style={{ ...row, justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <div style={row}>
          <Label color={t.text} size={14} weight={600}>Tokens by day</Label>
          <Label color={t.textSecondary} size={12}>Last 26 weeks · Local time</Label>
        </div>
        {calendar && <Label color={t.textSecondary} size={12}>{calendarCaption(calendar, tokens)}</Label>}
      </div>
      {calendar ? <div testId="usage-calendar" style={{ ...row, gap: 2, alignItems: 'flex-start' }}>
        <div style={{ ...column, gap: 2, width: 28, flexShrink: 0 }}>
          {WEEKDAYS.map((name, i) => <div key={i} style={{ height: CELL }}><Label color={t.textSecondary} size={9} lineHeight={CELL}>{name}</Label></div>)}
        </div>
        {calendar.weeks.map(week => <div key={week[0]!.day} style={{ ...column, gap: 2 }}>
          {week.map(cell => {
            const level = dayLevel(cell, calendar.maxTokens)
            const unknown = dayUnknown(cell)
            return <div key={cell.day} testId={`usage-day-${cell.day}`} aria-label={daySummary(cell, dayName(cell.day), tokens)}
              onMouseEnter={() => setHovered(cell)} onMouseLeave={() => setHovered(current => current?.day === cell.day ? null : current)}
              style={{ width: CELL, height: CELL, borderRadius: 2, backgroundColor: cell.future ? 'transparent' : palette[level],
                ...(hovered?.day === cell.day ? { borderWidth: 1, borderColor: t.text } : unknown ? { borderWidth: 1, borderColor: t.textSecondary } : {}) }} />
          })}
        </div>)}
      </div> : failed ? <div role="alert"><Label color={t.textSecondary} size={12}>Could not load daily usage. Refresh to try again.</Label></div> : <Skeleton height={7 * CELL + 12} />}
      <div style={{ ...row, justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <Label color={t.textSecondary} size={11}>{hovered ? daySummary(hovered, dayName(hovered.day), tokens) : 'Outlined days had turns that reported no usage.'}</Label>
        <div style={{ ...row, gap: 5 }}>
          <Label color={t.textSecondary} size={11}>Fewer tokens</Label>
          {palette.map(color => <div key={color} style={{ width: CELL, height: CELL, borderRadius: 2, backgroundColor: color }} />)}
          <Label color={t.textSecondary} size={11}>More</Label>
        </div>
      </div>
    </div>
  </div>
}
