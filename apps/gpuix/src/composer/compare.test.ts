import { expect, test } from 'bun:test'
import {
  MAX_COMPARE_RUNS,
  normalizeCompare,
  resolveCompareRun,
  retargetCompare,
  soleCompareRoute,
  toggleCompare,
  unavailableCompareKind,
  type CompareSelection,
} from './compare.ts'

const route = (kind: string, instance: string, model: string, extra: Partial<CompareSelection> = {}): CompareSelection =>
  ({ provider: { kind: kind as never, instance }, model, ...extra })
const account = (kind: string, instance: string, key: string | null) =>
  ({ provider: { kind, instance }, key }) as never

test('the first shift-click seeds the set with the current route, so the count is the runs sending starts', () => {
  const current = route('claude-code', 'default', 'opus')
  const clicked = route('codex', 'default', 'gpt')
  expect(toggleCompare([], current, clicked)).toEqual([current, clicked])
  // Shift-clicking the current model itself starts a set of one: an ordinary send.
  expect(toggleCompare([], current, current)).toEqual([current])
})

test('toggling a selected route removes it; the set is capped', () => {
  const current = route('claude-code', 'default', 'opus')
  const other = route('codex', 'default', 'gpt')
  expect(toggleCompare([current, other], current, other)).toEqual([current])
  const full = Array.from({ length: MAX_COMPARE_RUNS }, (_, i) => route('codex', 'default', `m${i}`))
  expect(toggleCompare(full, current, route('omp', 'default', 'x'))).toHaveLength(MAX_COMPARE_RUNS)
})

test('changing the primary route after picking retargets its entry, effort included', () => {
  const current = route('claude-code', 'default', 'opus', { effort: 'high' })
  const other = route('codex', 'default', 'gpt')
  // Effort stepped on the chip: the captured entry follows instead of sending the old effort.
  expect(retargetCompare([current, other], current, { ...current, effort: 'low' }))
    .toEqual([{ ...current, effort: 'low' }, other])
  // Another model chosen as primary replaces its entry in place, order kept.
  const picked = route('claude-code', 'default', 'sonnet', { effort: 'low' })
  expect(retargetCompare([current, other], current, picked)).toEqual([picked, other])
  // Landing on a route already in the set merges into the new entry, no duplicate run.
  expect(retargetCompare([current, other], current, { ...other, effort: 'high' }))
    .toEqual([{ ...other, effort: 'high' }])
  // A primary that was unchecked out of the set does not rejoin it by changing.
  expect(retargetCompare([other], current, picked)).toEqual([other])
  expect(retargetCompare([], current, picked)).toEqual([])
})

test('unchecking the current model leaves the other route standing as the draft route', () => {
  const current = route('claude-code', 'default', 'opus')
  const other = route('codex', 'default', 'gpt')
  expect(soleCompareRoute(toggleCompare([current, other], current, current), current)).toEqual(other)
  // A set of just the current route, or a real comparison, adopts nothing.
  expect(soleCompareRoute([current], current)).toBeUndefined()
  expect(soleCompareRoute([current, other], current)).toBeUndefined()
  expect(soleCompareRoute([], current)).toBeUndefined()
})

test('a stored set survives a draft move: duplicates and malformed entries drop, routes keep their order', () => {
  const a = route('claude-code', 'work', 'opus', { pinAccount: true, accountKey: 'claude-code:work@x.dev', effort: 'high' })
  const b = route('codex', 'default', 'gpt')
  expect(normalizeCompare([a, b, a, null, { provider: { kind: 'codex' } }, 'junk'])).toEqual([a, b])
  expect(normalizeCompare(undefined)).toEqual([])
})

test('a pinned route resolves to the same account on the target machine, under that machine’s id', () => {
  const selection = route('claude-code', 'old-id', 'opus', { pinAccount: true, accountKey: 'claude-code:work@x.dev', effort: 'high' })
  const accounts = [account('claude-code', 'default', 'claude-code:me@x.dev'), account('claude-code', 'new-id', 'claude-code:work@x.dev')]
  expect(resolveCompareRun(selection, accounts)).toEqual({
    provider: { kind: 'claude-code', instance: 'new-id' }, pinAccount: true, model: 'opus', effort: 'high',
  })
})

test('an account the target machine does not have falls back to its own login, never a foreign id', () => {
  const selection = route('claude-code', 'old-id', 'opus', { pinAccount: true, accountKey: 'claude-code:work@x.dev' })
  const accounts = [account('claude-code', 'default', 'claude-code:me@x.dev')]
  expect(resolveCompareRun(selection, accounts)).toEqual({
    provider: { kind: 'claude-code', instance: 'default' }, pinAccount: false, model: 'opus', effort: undefined,
  })
  // Accounts not read yet: the route stands as picked instead of switching silently.
  expect(resolveCompareRun(selection, []).provider.instance).toBe('old-id')
})

test('an unpinned route sends as the target machine’s default', () => {
  expect(resolveCompareRun(route('codex', 'default', 'gpt'), [])).toEqual({
    provider: { kind: 'codex', instance: 'default' }, pinAccount: false, model: 'gpt', effort: undefined,
  })
})

test('a route whose agent is unavailable on the target is named before sending', () => {
  const selections = [route('claude-code', 'default', 'opus'), route('codex', 'default', 'gpt')]
  const available = [{ kind: 'claude-code' as never, available: true }, { kind: 'codex' as never, available: false }]
  expect(unavailableCompareKind(selections, available)).toBe('codex')
  expect(unavailableCompareKind(selections.slice(0, 1), available)).toBeUndefined()
})
