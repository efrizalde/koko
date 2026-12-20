import { afterEach, expect, test } from 'bun:test'
import { createElement } from 'react'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { Diff, ThreadId, TurnId } from '../../../../packages/koko-client/src/types.ts'
import {
  DIFF_RETENTION,
  loadedTurnDiff,
  resetRowState,
  setLoadedTurnDiffForTest,
  transcriptStoreCacheStats,
  useTurnDiff,
} from './store.ts'
import { BoundedRetention, estimateRetainedBytes } from './storeRetention.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

afterEach(() => { resetRowState() })

const diff = (turn: number, files = 4, text = ''): Diff => ({
  from: 'a',
  to: 'b',
  patch: text,
  files: Array.from({ length: files }, (_, i) => ({
    path: `src/file-${turn}-${i}.ts`,
    status: 'modified',
    additions: 2,
    deletions: 1,
    binary: false,
  })),
})

test('bounded retention evicts the oldest unpinned entries and touches on get but not peek', () => {
  let owners = new Set<string>(['visible'])
  const cache = new BoundedRetention<string, number>({
    maxEntries: 3,
    weigh: () => 10,
    protectedOwners: () => owners,
  })
  cache.set('a', 1, 'visible')
  cache.set('b', 2, 'hidden')
  cache.set('c', 3, 'hidden')
  expect(cache.peek('a')).toBe(1)
  expect(cache.peek('a')).toBe(1)
  // a is visible so the old hidden entry b goes first, and peek kept the order.
  cache.set('d', 4, 'hidden')
  expect([...cache.has('b') ? ['b'] : [], ...cache.has('c') ? ['c'] : [], ...cache.has('d') ? ['d'] : []].sort()).toEqual(['c', 'd'])
  expect(cache.has('a')).toBe(true)
  // Without protected entries, get moves an entry to newest while peek does not.
  owners = new Set()
  cache.set('e', 5, 'hidden')
  cache.get('c')
  cache.peek('d')
  cache.set('f', 6, 'hidden')
  expect(cache.has('d')).toBe(false)
  expect(cache.has('c')).toBe(true)
  expect(cache.size).toBe(3)
})

test('bounded retention honors byte budgets and never retains an oversized entry', () => {
  const cache = new BoundedRetention<string, string>({
    maxEntries: 100,
    maxBytes: 100,
    weigh: value => value.length * 2,
  })
  expect(cache.set('a', 'x'.repeat(20))).toBe(true) // 40 bytes
  expect(cache.set('b', 'x'.repeat(30))).toBe(true) // 60 bytes
  expect(cache.retainedBytes).toBe(100)
  expect(cache.set('c', 'x'.repeat(10))).toBe(true) // 20 bytes: a goes
  expect(cache.has('a')).toBe(false)
  expect(cache.has('b')).toBe(true)
  expect(cache.retainedBytes).toBe(80)
  expect(cache.set('huge', 'x'.repeat(100))).toBe(false) // 200 bytes
  expect(cache.has('huge')).toBe(false)
  expect(cache.stats().skipped).toBe(1)
  expect(cache.retainedBytes).toBe(80)
  // Updating an existing key replaces its weight instead of adding to it.
  expect(cache.set('b', 'x'.repeat(5))).toBe(true)
  expect(cache.retainedBytes).toBe(20 + 10)
})

test('pinned entries survive trimming, and deletion maintains byte accounting', () => {
  const pinned = new Set(['pin'])
  const cache = new BoundedRetention<string, number>({
    maxEntries: 2,
    weigh: () => 10,
    isPinned: key => pinned.has(key),
  })
  cache.set('pin', 1)
  cache.set('old', 2)
  cache.set('new', 3)
  expect(cache.has('old')).toBe(false)
  expect(cache.has('pin')).toBe(true)
  cache.set('newer', 4)
  expect(cache.has('new')).toBe(false)
  expect(cache.retainedBytes).toBe(20)
  expect(cache.deleteWhere(key => key.startsWith('n'))).toBe(1)
  expect(cache.retainedBytes).toBe(10)
  cache.clear()
  expect(cache.stats()).toEqual({ entries: 0, bytes: 0, evicted: 0, skipped: 0 })
})

test('mounted oversized results stay readable until release and shrink without another write', () => {
  const pinned = new Set(['visible'])
  const cache = new BoundedRetention<string, string>({
    maxEntries: 1, maxBytes: 8, weigh: text => text.length, isPinned: key => pinned.has(key),
  })
  expect(cache.set('visible', 'large result')).toBe(true)
  expect(cache.peek('visible')).toBe('large result')
  pinned.clear()
  cache.trim()
  expect(cache.retainedBytes).toBe(0)
  expect(cache.size).toBe(0)
})

test('many threads keep diff metadata bounded and drop the oldest inactive entries', () => {
  const threads = 300
  const turns = 12
  for (let t = 0; t < threads; t++) {
    for (let k = 0; k < turns; k++) setLoadedTurnDiffForTest(`work-thread-${t}` as ThreadId, `turn-${k}` as TurnId, diff(t * turns + k))
  }
  const stats = transcriptStoreCacheStats().diffs
  expect(stats.entries).toBeLessThanOrEqual(DIFF_RETENTION.entries)
  expect(stats.bytes).toBeLessThanOrEqual(DIFF_RETENTION.bytes)
  expect(stats.evicted).toBeGreaterThan(0)
  let retained = 0
  let kept = 0
  for (let t = 0; t < threads; t++) {
    for (let k = 0; k < turns; k++) {
      if (loadedTurnDiff(`work-thread-${t}` as ThreadId, `turn-${k}` as TurnId) !== undefined) {
        retained++
        if (t === threads - 1) kept++
      }
    }
  }
  expect(retained).toBe(stats.entries)
  expect(retained).toBeLessThan(threads * turns)
  expect(kept).toBe(turns)
  expect(loadedTurnDiff(`work-thread-${0}` as ThreadId, `turn-${0}` as TurnId)).toBeUndefined()
})

test('a byte-heavy diff workload stays within the byte budget', () => {
  const big = 'x'.repeat(20_000)
  for (let i = 0; i < 500; i++) setLoadedTurnDiffForTest(`heavy-${i}` as ThreadId, 'turn' as TurnId, diff(i, 1, big))
  const stats = transcriptStoreCacheStats().diffs
  expect(stats.entries).toBeLessThan(500)
  expect(stats.bytes).toBeLessThanOrEqual(DIFF_RETENTION.bytes)
  expect(stats.skipped).toBe(0)
})

test('retained byte estimates bound objects and strings', () => {
  expect(estimateRetainedBytes('abc')).toBe(6)
  const estimate = estimateRetainedBytes({ a: 'abcd', b: [1, 'z'], c: null })
  expect(estimate).toBeGreaterThan(32 + 4 + 8)
  expect(estimateRetainedBytes({ n: 1 }, { nodes: 0 })).toBe(0)
})

test('a mounted diff card stays pinned while other threads fill the cache', () => {
  const pinned = 'pinned-thread' as ThreadId
  setLoadedTurnDiffForTest(pinned, 'turn-a' as TurnId, diff(0))
  const renderer = { applyBatch() { return [] }, setWindowKeyEvents() {}, setWindowSelectionChange() {} }
  const root = createRoot(renderer)
  function Probe() {
    const value = useTurnDiff(pinned, 'turn-a' as TurnId, false)
    return createElement('text', null, value ? 'yes' : 'no')
  }
  try {
    flushSync(() => root.render(createElement(Probe)))
    expect(transcriptStoreCacheStats().pinnedDiffs).toBe(1)
    for (let i = 0; i < DIFF_RETENTION.entries + 100; i++) setLoadedTurnDiffForTest(`fill-${i}` as ThreadId, 'turn' as TurnId, diff(i))
    expect(loadedTurnDiff(pinned, 'turn-a' as TurnId)).toBeDefined()
    expect(transcriptStoreCacheStats().diffs.entries).toBeLessThanOrEqual(DIFF_RETENTION.entries)
    expect(transcriptStoreCacheStats().diffs.evicted).toBeGreaterThan(0)
    root.unmount()
    expect(transcriptStoreCacheStats().pinnedDiffs).toBe(0)
  } finally {
    root.unmount()
  }
})
