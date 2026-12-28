// Usage → Most active (#293): sleek three-column hairline strip naming the project, agent and model you worked
// with most in the chosen period. Read from `usage.summary` only: nothing new is recorded and nothing leaves
// the machine. The daily token calendar lives in the unified bottom Activity section (`ActiveHours.tsx`).
import { useEffect, useMemo, useState } from 'react'
import type { UsageRow } from '../../../../packages/koko-client/src/types.ts'
import { Skeleton } from '../kit/Skeleton.tsx'
import { getClient } from '../state.ts'
import { ink, Label, ProviderMark, useTheme } from '../ui.tsx'
import { providerColor } from './ActivityChart.tsx'
import { combine, rangeStart, type Period } from './activity.ts'
import { column, row } from './controls.tsx'
import { highlights } from './profile.ts'
import { useBoxWidth } from './useBoxWidth.ts'

export function UsageProfile({ period, provider, now, revision, providerName }: { period: Period; provider: string; now: number; revision: number; providerName: (key: string) => string }) {
  const t = useTheme()
  const light = t.variant === 'light'
  const [boxRef, boxWidth] = useBoxWidth()
  const [breakdowns, setBreakdowns] = useState<{ period: Period; projects: UsageRow[]; models: UsageRow[] } | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const client = getClient()
    if (!client) return
    let canceled = false
    setFailed(false)
    const params = { since: rangeStart(period, now), pooled: true, split_by_provider: true, api_equivalent: true }
    void Promise.all([
      client.call('usage.summary', { ...params, group_by: 'project' }),
      client.call('usage.summary', { ...params, group_by: 'model' }),
    ]).then(([projects, models]) => {
      if (!canceled) { setBreakdowns({ period, projects: projects.rows, models: models.rows }); setFailed(false) }
    }, () => { if (!canceled) setFailed(true) })
    return () => { canceled = true }
  }, [period, now, revision])

  const tiles = useMemo(() => breakdowns && highlights({
    projects: combine(breakdowns.projects, provider),
    providers: combine(breakdowns.models, '', r => r.provider ?? 'unknown').filter(r => !provider || r.key === provider),
    models: combine(breakdowns.models, provider),
  }, { provider: providerName }), [breakdowns, provider, providerName])

  const stacked = boxWidth > 0 && boxWidth < 540
  const totalTurns = tiles?.[0]?.totalTurns ?? 0
  const barColor = (key: string, winnerKey: string) =>
    key === 'provider' && winnerKey !== 'unknown' ? providerColor(winnerKey, light)
      : key === 'project' ? ink(t, 0.72)
      : ink(t, 0.45)

  return <div ref={boxRef} testId="usage-profile" style={{ ...column, gap: 10 }}>
    <div style={{ ...row, justifyContent: 'space-between' }}>
      <Label color={t.text} size={14} weight={600}>Most active</Label>
      {totalTurns > 0 && <Label color={t.textSecondary} size={12}>{`${totalTurns.toLocaleString()} ${totalTurns === 1 ? 'turn' : 'turns'}`}</Label>}
    </div>

    {tiles ? tiles.length ? <div style={{
      ...(stacked ? column : row),
      gap: 0,
      alignItems: 'stretch',
      borderTopWidth: 1,
      borderBottomWidth: 1,
      borderColor: t.border,
    }}>
      {tiles.map((tile, i) => <div key={tile.key} testId={`usage-highlight-${tile.key}`} role="group" aria-label={`${tile.label}: ${tile.value}, ${tile.detail}`}
        style={{
          ...column,
          flexGrow: 1,
          flexBasis: stacked ? undefined : 0,
          minWidth: 0,
          gap: 7,
          paddingTop: 12,
          paddingBottom: 13,
          paddingLeft: stacked ? 0 : i === 0 ? 0 : 18,
          paddingRight: stacked ? 0 : i === tiles.length - 1 ? 0 : 18,
          ...(i > 0 ? (stacked ? { borderTopWidth: 1, borderColor: t.border } : { borderLeftWidth: 1, borderColor: t.border }) : {}),
        }}>
        <div style={{ ...row, justifyContent: 'space-between' }}>
          <Label color={t.textSecondary} size={11}>{tile.title}</Label>
          <Label color={t.textSecondary} size={12} weight={500}>{`${tile.share}%`}</Label>
        </div>
        <div style={{ ...row, gap: 6 }}>
          {tile.key === 'provider' && tile.winnerKey !== 'unknown' && <ProviderMark kind={tile.winnerKey} size={15} />}
          <Label color={t.text} size={15} weight={600} truncate style={{ minWidth: 0, flexShrink: 1 }}>{tile.value}</Label>
        </div>
        <div style={{ height: 2, width: '100%', backgroundColor: ink(t, 0.08), borderRadius: 2 }}>
          <div style={{ width: `${tile.share}%`, height: 2, backgroundColor: barColor(tile.key, tile.winnerKey), borderRadius: 2 }} />
        </div>
      </div>)}
    </div> : <Label color={t.textSecondary} size={12}>No turns in this period.</Label>
      : failed ? <div role="alert"><Label color={t.textSecondary} size={12}>Could not load highlights. Refresh to try again.</Label></div>
      : <div style={{ ...row, gap: 0, borderTopWidth: 1, borderBottomWidth: 1, borderColor: t.border }}>
        {[0, 1, 2].map(i => <div key={i} style={{ ...column, flexGrow: 1, flexBasis: 0, gap: 8, paddingTop: 12, paddingBottom: 13, paddingLeft: i ? 18 : 0, paddingRight: i === 2 ? 0 : 18, ...(i ? { borderLeftWidth: 1, borderColor: t.border } : {}) }}>
          <Skeleton width="38%" height={11} /><Skeleton width="70%" height={16} /><Skeleton height={2} />
        </div>)}
      </div>}
  </div>
}
