import type { UsageRow } from '../../../../packages/koko-client/src/types.ts'

export const PERIODS = [['24h', 'Last 24 hours'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ['all', 'All time']] as const
export type Period = typeof PERIODS[number][0]
export const METRICS = [
  { value: 'cost', label: 'Cost' }, { value: 'tokens', label: 'Tokens' }, { value: 'turns', label: 'Turns' },
] as const
export type Metric = typeof METRICS[number]['value']
export const inputTokens = (r: UsageRow) => r.usage.input_tokens + r.usage.cache_write_tokens
export function amount(r: UsageRow, metric: Metric): number {
  switch (metric) {
    case 'cost': return r.cost_usd
    case 'tokens': return inputTokens(r) + r.usage.output_tokens + r.usage.cache_read_tokens
    case 'turns': return r.turns
  }
}

export function missing(r: UsageRow, metric: Metric) {
  if (metric === 'turns') return false
  if (metric === 'cost') return r.cost_usd === 0 && !r.cost_estimated && (r.unpriced || (r.turns > 0 && r.unmeasured_turns === r.turns))
  return r.turns > 0 && r.unmeasured_turns === r.turns
}

const HOUR = 3600_000
const DAY = 24 * HOUR
export function rangeStart(period: Period, now: number) {
  if (period === 'all') return undefined
  // Include both partial hours rather than losing the beginning of the rolling window.
  const start = period === '24h' ? now - DAY : (Math.floor(now / DAY) - Number(period) + 1) * DAY
  return new Date(start).toISOString()
}

/** Recombine a split response for the table or heatmap without mutating cached RPC rows. */
export function combine(rows: UsageRow[], provider: string, keyOf = (r: UsageRow) => r.key): UsageRow[] {
  const groups = new Map<string, UsageRow>()
  for (const r of rows) {
    if (provider && r.provider !== provider) continue
    const key = keyOf(r)
    const sum = groups.get(key)
    if (!sum) {
      groups.set(key, { ...r, key, usage: { ...r.usage } })
      continue
    }
    if (sum.provider !== r.provider) sum.provider = undefined
    sum.turns += r.turns
    sum.unmeasured_turns = (sum.unmeasured_turns ?? 0) + (r.unmeasured_turns ?? 0)
    sum.partial_turns = (sum.partial_turns ?? 0) + (r.partial_turns ?? 0)
    sum.cost_usd += r.cost_usd
    sum.cost_estimated ||= r.cost_estimated
    sum.unpriced ||= r.unpriced
    if (r.cache_saved_usd !== undefined) sum.cache_saved_usd = (sum.cache_saved_usd ?? 0) + r.cache_saved_usd
    sum.usage.input_tokens += r.usage.input_tokens
    sum.usage.output_tokens += r.usage.output_tokens
    sum.usage.cache_read_tokens += r.usage.cache_read_tokens
    sum.usage.cache_write_tokens += r.usage.cache_write_tokens
  }
  return [...groups.values()]
}

export type Bucket = { key: string; label: string; parts: Map<string, number>; value: number; incomplete: boolean; missingProviders?: Set<string> }
// A timeline key's month (`YYYY-MM` or a day in it), or null when the key
// does not name one, so one damaged row cannot poison the whole range.
const monthOf = (key: string): number | null => {
  const match = /^(\d{4})-(0[1-9]|1[0-2])(?:-|$)/.exec(key)
  return match ? Number(match[1]) * 12 + Number(match[2]) - 1 : null
}
const monthDay = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
const monthYear = new Intl.DateTimeFormat(undefined, { month: 'short', year: '2-digit', timeZone: 'UTC' })

/** Daily or hourly on short ranges, calendar months (coarsened for long histories) for all time. */
export function activity(rows: UsageRow[], period: Period, now: number, metric: Metric, provider: string) {
  const hourly = period === '24h'
  const monthly = period === 'all'
  const end = new Date(now)
  const lastMonth = end.getUTCFullYear() * 12 + end.getUTCMonth()
  let firstMonth = lastMonth
  if (monthly) for (const r of rows) {
    if (provider && r.provider !== provider) continue
    const month = monthOf(r.key)
    if (month !== null) firstMonth = Math.min(firstMonth, month)
  }
  const stride = Math.ceil((lastMonth - firstMonth + 1) / 30)
  const size = monthly ? Math.floor((lastMonth - firstMonth) / stride) + 1 : hourly ? 25 : Number(period)
  const start = monthly ? firstMonth : Math.floor(now / (hourly ? HOUR : DAY)) - size + 1
  const buckets: Bucket[] = Array.from({ length: size }, (_, i) => {
    const month = firstMonth + i * stride
    const date = new Date(monthly ? Date.UTC(Math.floor(month / 12), month % 12) : (start + i) * (hourly ? HOUR : DAY))
    const key = date.toISOString().slice(0, hourly ? 13 : monthly ? 7 : 10)
    const label = hourly ? `${key.slice(11)}:00` : monthly ? monthYear.format(date) : monthDay.format(date)
    return { key, label, value: 0, parts: new Map(), incomplete: false }
  })
  const byKey = new Map(buckets.map(b => [b.key, b]))
  let unknown = 0
  for (const r of rows) {
    if (provider && r.provider !== provider) continue
    if (r.key === 'unknown') { unknown += r.turns; continue }
    const month = monthly ? monthOf(r.key) : 0
    if (month === null) continue
    const bucket = monthly ? buckets[Math.floor((month - firstMonth) / stride)] : byKey.get(r.key)
    if (!bucket) continue
    const id = r.provider ?? ''
    const n = amount(r, metric)
    if (missing(r, metric)) (bucket.missingProviders ??= new Set()).add(id)
    bucket.incomplete ||= (metric === 'cost' && !!r.unpriced) || (metric !== 'turns' && !!r.unmeasured_turns)
    bucket.parts.set(id, (bucket.parts.get(id) ?? 0) + n)
    bucket.value += n
  }
  return { buckets, unknown, stride }
}
