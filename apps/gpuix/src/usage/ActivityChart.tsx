import { useMemo, useState, type ReactNode } from 'react'
import type { ProviderKind, UsageRow } from '../../../../packages/koko-client/src/types.ts'
import { tokens, usd } from '@/lib/format'
import { PROVIDER_NAMES } from '@/lib/providerUsage'
import { Segmented } from '../kit/Segmented.tsx'
import { Tip } from '../nav/overlay.tsx'
import { DURATION, EASE } from '../motion/kit.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { ink, Label, ProviderMark, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { activity, amount, METRICS, missing, type Bucket, type Metric, type Period } from './activity.ts'
import { tokensText } from './activeHours.ts'
import { column, row } from './controls.tsx'
import { useBoxWidth } from './useBoxWidth.ts'

// Stable by provider across metrics and ranges. Each pair is dark / light.
const COLORS: Record<ProviderKind, [string, string]> = {
  'claude-code': ['#F08555', '#C85728'], codex: ['#E4E6EF', '#3B4558'], omp: ['#45C6AE', '#148477'],
  antigravity: ['#A08BEF', '#7853CA'], opencode: ['#629FF9', '#2368CC'], pi: ['#DF71AC', '#BE4081'],
  cursor: ['#4ABBD9', '#1689A6'], 'grok-build': ['#99C750', '#658E24'], acp: ['#E9BC5C', '#AD7817'],
}
export const providerColor = (key: string, light: boolean) => COLORS[key as ProviderKind]?.[light ? 1 : 0] ?? '#8192AC'
export const providerName = (key: string) => PROVIDER_NAMES[key] ?? (key || 'All providers')
export const dollars = (value: number) => value === 0 ? '$0.00' : usd(value)
const format = (n: number, metric: Metric) => metric === 'cost' ? dollars(n) : metric === 'turns' ? n.toLocaleString() : tokens(n)

function ceiling(max: number, metric: Metric) {
  if (!max) return 0
  const step = Math.pow(10, Math.floor(Math.log10(max / 4)))
  const unit = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(n => n * step * 4 >= max) ?? 10
  const tick = unit * step
  return (metric === 'cost' ? Math.max(.01, tick) : Math.ceil(tick)) * 4
}

/** Monotone cubic interpolation: horizontal at each extremum, no invented peaks or negative dips.
 * A missing measurement breaks the line; an empty interval is a real zero. GPUI tints one SVG mask per provider. */
function curve(buckets: Bucket[], key: string, width: number, height: number, scale: number) {
  const dx = width / Math.max(1, buckets.length - 1)
  const ys = buckets.map(b => {
    const n = b.parts.get(key) ?? 0
    return !n && b.missingProviders?.has(key) ? null : height - n * scale
  })
  const slope = ys.map((y, i) => {
    if (y == null) return 0
    const l = ys[i - 1], r = ys[i + 1]
    if (l == null) return (r ?? y) - y
    if (r == null) return y - l
    const a = y - l, b = r - y
    return a * b > 0 ? 2 * a * b / (a + b) : 0
  })
  let paths = ''
  for (let i = 0; i < ys.length; i++) {
    if (ys[i] == null) continue
    const start = i
    let line = `M${i * dx} ${ys[i]}`
    while (ys[i + 1] != null) {
      line += ` C${(i + 1 / 3) * dx} ${ys[i]! + slope[i] / 3} ${(i + 2 / 3) * dx} ${ys[i + 1]! - slope[i + 1] / 3} ${(i + 1) * dx} ${ys[i + 1]}`
      i++
    }
    if (start === i) paths += `<circle cx="${ys.length === 1 ? width / 2 : i * dx}" cy="${ys[i]}" r="3"/>`
    else paths += `<path d="${line} L${i * dx} ${height} H${start * dx} Z" fill-opacity="0.09"/><path d="${line}" stroke="black" stroke-width="2" fill="none"/>`
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${paths}</svg>`
}

type Props = {
  emptyMessage?: ReactNode;
  timeline: UsageRow[]; providers: UsageRow[]; total: UsageRow; period: Period; now: number
  metric: Metric; onMetric: (value: Metric) => void; provider: string; onProvider: (value: string) => void
}

export function ActivityChart({ emptyMessage, timeline, providers, period, now, total, metric, onMetric, provider, onProvider }: Props) {
  const t = useTheme()
  const light = t.variant === 'light'
  const [plot, measured] = useBoxWidth()
  const width = Math.round(measured)
  const [hover, setHover] = useState<number | null>(null)
  const { buckets, unknown, stride } = useMemo(() => activity(timeline, period, now, metric, provider), [timeline, period, now, metric, provider])
  const visible = useMemo(() => provider ? providers.filter(p => p.key === provider) : providers, [providers, provider])
  // Both columns use the same frame. Reserve one title row and one axis row in the plot.
  const frame = Math.max(visible.length === 2 ? 300 : 278, 66 + 58 * visible.length) + (total.unmeasured_turns ? 18 : 0) + (total.partial_turns ? 18 : 0)
  const height = frame - 66
  const transition = `${period}:${metric}:${provider}`
  const { lines, top } = useMemo(() => {
    const top = ceiling(Math.max(0, ...buckets.map(b => Math.max(...b.parts.values()))), metric)
    const keys = visible.length ? visible.map(p => p.key) : ['']
    const lines = width ? keys.map(key => ({ key, source: curve(buckets, key, width, height, top ? height / top : 0) })) : []
    return { lines, top }
  }, [buckets, visible, metric, width, height])
  const active = hover === null ? undefined : buckets[hover]
  const hourly = period === '24h'
  const grain = hourly ? 'Hourly' : period !== 'all' ? 'Daily' : stride === 1 ? 'Monthly' : `Every ${stride} months ·`
  const value = amount(total, metric)
  const last = buckets.length - 1
  const axis = (n: number) => metric === 'cost' && n ? dollars(n) : tokens(n)
  const cost = missing(total, 'cost') ? 'Partial cost' : `${dollars(total.cost_usd)}${total.unpriced ? '+' : ''}`
  const note = metric === 'cost' ? total.unpriced ? 'Partial cost · see Prices' : total.cost_estimated ? 'API estimate' : 'Reported cost' : `${cost} API equivalent`
  const headline = missing(total, metric) ? '—' : metric === 'cost' && !total.turns && !value ? '$0' : format(value, metric)
  return <div style={{ ...row, alignItems: 'flex-start', gap: 28, flexWrap: 'wrap', paddingTop: 4, paddingBottom: unknown || hourly ? 40 : 24, borderBottomWidth: 1, borderColor: t.border }}>
    <div testId="usage-stats" style={{ ...column, width: 288, height: frame, justifyContent: 'space-between' }}>
      <div style={{ ...column, gap: 4 }}>
        {emptyMessage && <Label color={t.textSecondary} size={13}>{metric === 'cost' ? 'Total usage cost' : metric === 'tokens' ? 'Total tokens' : 'Total turns'}</Label>}
        <Label color={t.text} size={36} weight={600} lineHeight={44}>{headline}</Label>
        <Label color={t.textSecondary} size={12}>{emptyMessage ? '0 recorded turns' : `${metric === 'turns' ? `${tokensText(total, tokens)} tokens` : `${total.turns.toLocaleString()} turns`} · ${note}`}</Label>
        {!!total.unmeasured_turns && <Label color={t.warning} size={11}>{`${total.unmeasured_turns.toLocaleString()} turns without usage`}</Label>}
        {!!total.partial_turns && <Label color={t.warning} size={11}>{`${total.partial_turns.toLocaleString()} partial turns`}</Label>}
      </div>
      {visible.map(p => {
        const n = amount(p, metric)
        const share = value && !missing(p, metric) ? `${(100 * n / value).toFixed(1)}% of ${metric}` : '—'
        const toggle = () => onProvider(provider ? '' : p.key)
        const detail = metric === 'cost' ? `${tokensText(p, tokens)} tokens` : missing(p, 'cost') ? 'Cost unknown' : dollars(p.cost_usd)
        return <div key={p.key} role="button" tabIndex={0} testId={`usage-filter-${p.key}`} aria-label={`Filter ${providerName(p.key)}`} aria-pressed={!!provider}
          onClick={toggle} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') toggle() }}
          style={{ ...column, gap: 5, paddingTop: 3, paddingBottom: 3, borderRadius: 6, cursor: 'pointer', hover: { backgroundColor: ink(t, .05) } }}>
          <div style={{ ...row, gap: 7 }}>
            <div style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: providerColor(p.key, light) }} />
            <ProviderMark kind={p.key} size={15} />
            <Label color={t.text} size={13} weight={500}>{providerName(p.key)}</Label>
            <Label color={t.textSecondary} size={11} style={{ flexGrow: 1 }}>{metric === 'turns' ? '' : `${p.turns.toLocaleString()} turns`}</Label>
            <Label color={t.text} weight={600} size={14}>{missing(p, metric) ? '—' : format(n, metric)}</Label>
          </div>
          <Label color={t.textSecondary} size={12}>{`${share} · ${detail}`}</Label>
        </div>
      })}
      {visible.length < 3 && <div style={{ ...column, gap: 8, borderTopWidth: 1, borderColor: t.border, paddingTop: 12 }}>
        {Object.entries({ Input: total.usage.input_tokens, Output: total.usage.output_tokens, 'Cache read': total.usage.cache_read_tokens, 'Cache write': total.usage.cache_write_tokens, ...(((total.usage.other_input_tokens ?? 0) + (total.usage.other_output_tokens ?? 0) + (total.usage.other_cache_read_tokens ?? 0) + (total.usage.other_cache_write_tokens ?? 0)) > 0 ? { 'Subagents and other': (total.usage.other_input_tokens ?? 0) + (total.usage.other_output_tokens ?? 0) + (total.usage.other_cache_read_tokens ?? 0) + (total.usage.other_cache_write_tokens ?? 0) } : {}) }).map(([name, count]) =>
          <div key={name} style={{ ...row, justifyContent: 'space-between' }}>
            <Label color={t.textSecondary} size={12}>{name}</Label>
            <Label color={t.text} size={12}>{missing(total, 'tokens') ? '—' : tokens(count)}</Label>
          </div>)}
      </div>}
    </div>
    <div testId="usage-plot-pane" style={{ ...column, flexBasis: 360, flexGrow: 1, height: frame, gap: 20 }}>
      <div style={{ ...row, height: 24, justifyContent: 'space-between' }}>
        <Label color={t.text} size={14} weight={600}>{`${grain} ${metric}`}</Label>
        <Segmented size="sm" aria-label="Activity metric" testId="usage-metric" options={METRICS} value={metric} onChange={v => onMetric(v as Metric)} />
      </div>
      <div testId="usage-chart" style={{ ...column, position: 'relative' }}>
        {[4, 3, 2, 1, 0].map(i => <div key={i} style={{ ...row, position: 'absolute', left: 0, right: 0, top: height * (1 - i / 4) - 8, height: 16, pointerEvents: 'none' }}>
          <Label color={t.textSecondary} size={11} style={{ width: 56, textAlign: 'right' }}>{top || !i ? axis(top * i / 4) : ''}</Label>
          <div style={{ flexGrow: 1, height: 1, backgroundColor: i ? ink(t, .08) : t.border }} />
        </div>)}
        <div ref={plot} style={{ position: 'relative', marginLeft: 64, height }}>
          {lines.map(l => <div key={`${transition}:${l.key}`} style={{ position: 'absolute', top: 0, left: 0, width, height, pointerEvents: 'none' }}
            paintTransform={PATCHED_NATIVE && !REDUCED_MOTION ? {
              initial: { scaleY: .8 }, animate: { scaleY: 1 }, origin: [.5, 1],
              transition: { duration: DURATION.medium, ease: [...EASE.smoothOut] },
            } : undefined}>
            <svg testId={`usage-curve-${l.key}`} source={l.source} style={{ width, height, color: providerColor(l.key, light), pointerEvents: 'none' }} />
          </div>)}
          {active && <div style={{ position: 'absolute', left: last ? hover! * width / last : width / 2, height, width: 1, backgroundColor: ink(t, .3), pointerEvents: 'none' }}>
            {lines.map(({ key }) => !active.missingProviders?.has(key) && <div key={key} style={{ position: 'absolute', top: height - (active.parts.get(key) ?? 0) * height / (top || 1) - 4, left: -4, width: 8, height: 8, borderRadius: 4, backgroundColor: providerColor(key, light) }} />)}
          </div>}
          {emptyMessage && <div style={{ ...column, position: 'absolute', left: 0, right: 0, top: 0, height, justifyContent: 'center', alignItems: 'center' }}>
            <div style={{ ...column, gap: 8, alignItems: 'center', maxWidth: '100%', padding: 16, backgroundColor: t.content }}>{emptyMessage}</div>
          </div>}
          {!emptyMessage && buckets.map((b, i) => {
            const amounts = lines.map(({ key }) => `${providerName(key)}: ${b.missingProviders?.has(key) ? 'Unknown' : format(b.parts.get(key) ?? 0, metric)}`)
            const help = [`${b.key.replace('T', ' ')}${hourly ? ':00' : ''} UTC`, ...amounts, b.incomplete && 'Partial data'].filter(Boolean).join(' · ')
            return <div key={b.key} style={{ position: 'absolute', left: last ? Math.max(0, i - .5) * width / last : 0, width: last ? width / last * (i === 0 || i === last ? .5 : 1) : width }}>
              <Tip label={help}><div tabIndex={0} aria-label={help} testId={`usage-point-${i}`} style={{ height, width: '100%' }}
                onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} onFocus={() => setHover(i)} onBlur={() => setHover(null)} /></Tip>
            </div>
          })}
        </div>
        <div style={{ ...row, height: 14, marginLeft: 64, marginTop: 8, justifyContent: last ? 'space-between' : 'center' }}>
          {buckets.map((b, i) => (i === 0 || i === last || (last > 2 && i === Math.round(last / 2))) && <Label key={b.key} color={t.textSecondary} size={10}>{b.label.toUpperCase()}</Label>)}
        </div>
        {(!!unknown || hourly) && <Label color={t.textSecondary} size={11} style={{ position: 'absolute', top: height + 26, left: 64 }}>{[hourly && 'UTC · First and last hours are partial', unknown > 0 && `${unknown} turns without an hour excluded`].filter(Boolean).join(' · ')}</Label>}
      </div>
    </div>
  </div>
}
