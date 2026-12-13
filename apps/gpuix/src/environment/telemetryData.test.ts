import { expect, test } from 'bun:test'
import type { ProviderLimits } from '../../../../packages/koko-client/src/types.ts'
import { capacity, threadLimits } from './telemetryData.ts'

const global: ProviderLimits = { provider: 'codex', limits: [{ name: 'Weekly', used_percent: 90, window_minutes: 10080, resets_at: null }] }
const cli = { kind: 'codex', instance: 'default' } as const

test('a named default’s global quota never appears on the CLI account or an unreported account', () => {
  const result = { providers: [global], accounts: [{ ...global, instance: 'work' }] }
  expect(threadLimits(result, cli)).toBeUndefined()
  expect(threadLimits(result, { kind: 'codex', instance: 'other' })).toBeUndefined()
  expect(threadLimits(result, { kind: 'codex', instance: 'work' })?.limits[0]?.used_percent).toBe(90)
})

test('a single CLI account still uses its provider’s global quota alongside another provider’s accounts', () => {
  const result = { providers: [global], accounts: [{ ...global, provider: 'cursor' as const, instance: 'work' }] }
  expect(threadLimits(result, cli)?.limits[0]?.used_percent).toBe(90)
  expect(threadLimits(result, { kind: 'codex', instance: 'work' })).toBeUndefined()
})

test('full storage is distinct from an unavailable or invalid reading', () => {
  expect(capacity(1024, 0)?.percent).toBe(100)
  expect(capacity(1024, null)).toBeNull()
  expect(capacity(0, 0)).toBeNull()
  expect(capacity(1024, 1025)).toBeNull()
})
