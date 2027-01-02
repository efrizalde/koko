import { expect, test } from 'bun:test'
import { tokens } from '../shared/lib/format.ts'
import type { ProviderKind, UsageRow } from '../../../../packages/koko-client/src/types.ts'
import { activity, amount, combine, inputTokens, missing, rangeStart } from './activity.ts'

test('token counts switch to billions before rounding to 1000M', () => {
  expect([280_600_000, 999_950_000, 1_000_000_000, 2_543_100_000].map(tokens)).toEqual(['280.6M', '1.00B', '1.00B', '2.54B'])
})

const now = Date.parse('2026-01-02T02:45:00Z')
const row = (provider: ProviderKind, key: string, cost: number): UsageRow => ({
  provider, key, turns: 1, cost_usd: cost,
  usage: { input_tokens: 20, output_tokens: 5, cache_read_tokens: 80, cache_write_tokens: 2 },
})

test('the same model on different providers filters without dropping part of its overall price or cache', () => {
  const rows = [row('codex', 'shared', 2), { ...row('omp', 'shared', 5), cost_estimated: true }]
  const [all] = combine(rows, '')
  expect(all.cost_usd).toBe(7)
  expect(all.cost_estimated).toBe(true)
  expect(inputTokens(all)).toBe(44)
  expect(all.usage.cache_read_tokens).toBe(160)
  expect(amount(all, 'tokens')).toBe(214)
  expect(all.cache_saved_usd).toBeUndefined()
  const [saved] = combine([{ ...row('codex', 'shared', 2), cache_saved_usd: 1.5 }, row('omp', 'shared', 5)], '')
  expect(saved.cache_saved_usd).toBe(1.5)
  const [only] = combine(rows, 'codex')
  expect([only.cost_usd, inputTokens(only), only.usage.output_tokens, only.usage.cache_read_tokens]).toEqual([2, 22, 5, 80])
})

test('a seven day chart keeps empty days and independent provider amounts across the new year', () => {
  expect(rangeStart('7', now)).toBe('2025-12-27T00:00:00.000Z')
  const rows = [row('codex', '2025-12-31', 1), row('omp', '2025-12-31', 2), row('omp', '2026-01-02', 4)]
  const { buckets } = activity(rows, '7', now, 'cost', '')
  expect(buckets.map(b => b.value)).toEqual([0, 0, 0, 0, 3, 0, 4])
  expect([...buckets[4].parts]).toEqual([['codex', 1], ['omp', 2]])
  expect(activity(rows, '7', now, 'tokens', 'omp').buckets.map(b => b.value)).toEqual([0, 0, 0, 0, 107, 0, 107])
  expect(activity(rows, 'all', now, 'cost', '').buckets.map(b => b.value)).toEqual([3, 4])
})

test('rolling 24 hours keeps the two partial hours separate and never places unknown hours at midnight', () => {
  expect(rangeStart('24h', now)).toBe('2026-01-01T02:45:00.000Z')
  const rows = [row('omp', '2026-01-01T02', 2), row('omp', '2026-01-02T02', 7), row('codex', 'unknown', 10)]
  const { buckets, unknown } = activity(rows, '24h', now, 'cost', '')
  expect(buckets.length).toBe(25)
  expect([buckets[0].value, buckets[22].value, buckets[24].value, unknown]).toEqual([2, 0, 7, 1])
})

test('missing prices, explicit zeroes and silent turns are distinct', () => {
  const free = row('codex', '2026-01-02', 0)
  const unknown = { ...free, unpriced: true }
  expect(missing(free, 'cost')).toBe(false)
  expect(missing(unknown, 'cost')).toBe(true)
  expect(missing({ ...free, unmeasured_turns: 1 }, 'tokens')).toBe(true)
  expect(activity([unknown], '7', now, 'cost', '').buckets.at(-1)?.incomplete).toBe(true)
})

test('an all time chart spans only the shown provider, and one damaged key hides nothing', () => {
  const rows = [row('codex', '2020-01-15', 100), row('omp', 'garbage', 99), row('omp', '2025-12-31', 2), row('omp', '2026-01-02', 4)]
  expect(activity(rows, 'all', now, 'cost', 'omp').buckets.map(b => b.value)).toEqual([2, 4])
  expect(activity(rows, 'all', now, 'cost', '').buckets.at(-1)?.value).toBe(4)
})
