// What makes a thread open instantly (#248), kept apart from `state.ts` so it has no app imports: which daemons
// answer `as_of_seq` / `gap_snapshot` / list cursors, first pages fetched ahead of a click (prefetch), the cursor each
// cached copy reflects, and the delayed "Syncing" state a pane shows while it has nothing to draw.
import { useSyncExternalStore } from 'react'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { createSyncIndicator, type SyncIndicator } from '../../../../packages/koko-client/src/syncIndicator.ts'
import type { Block, ThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import type { StartupThreadIndex } from './openFlow.ts'
import { estimateRetainedBytes } from './storeRetention.ts'

// ---- daemon capabilities, learned from answers ----

const capable = new WeakMap<KokoClient, boolean>()
/** true: the daemon answers `as_of_seq`, `gap_snapshot` and list cursors; false: it does not; undefined: unknown yet. */
export const isCapable = (client: KokoClient): boolean | undefined => capable.get(client)
export function learnCapable(client: KokoClient, value: boolean) { capable.set(client, value) }

// ---- the startup thread index a cold restore verifies its cache against (#530) ----

/**
 * The first thread list of a cold local start, registered before it is asked for so a restored cached chat can
 * check itself against the answer already in flight. Only a cold start registers one: on a warm start the page
 * cache answers faster than the index, so the restore's page fetch and the index stay parallel and nothing waits.
 */
let startupIndex: { owner: KokoClient; promise: Promise<StartupThreadIndex | null>; settle: (value: StartupThreadIndex | null) => void } | undefined
export function registerStartupIndex(owner: KokoClient, cold: boolean): Promise<StartupThreadIndex | null> | undefined {
  if (!cold) return undefined
  if (startupIndex?.owner === owner) return startupIndex.promise
  let settle!: (value: StartupThreadIndex | null) => void
  const promise = new Promise<StartupThreadIndex | null>(resolve => { settle = resolve })
  startupIndex = { owner, promise, settle }
  return promise
}
export const startupIndexFor = (owner: KokoClient) => startupIndex?.owner === owner ? startupIndex.promise : undefined
/** The index answered (or failed: `null`, which sends every waiting restore to the page). Settling twice is a no-op. */
export function settleStartupIndex(owner: KokoClient, value: StartupThreadIndex | null) {
  if (startupIndex?.owner === owner) startupIndex.settle(value)
}
export function clearStartupIndex(owner?: KokoClient) {
  if (!owner || startupIndex?.owner === owner) { startupIndex?.settle(null); startupIndex = undefined }
}

// ---- copies a click can draw at once ----

export interface WarmCopy { lastSeq: number; data: ThreadState }
/** First pages fetched ahead of a click, most recent last. Taken (not copied) by the open that uses one. */
const prefetched = new Map<string, WarmCopy>()
export const PREFETCHED_MAX = 8
export function putPrefetched(key: string, copy: WarmCopy) {
  prefetched.delete(key)
  prefetched.set(key, copy)
  while (prefetched.size > PREFETCHED_MAX) prefetched.delete(prefetched.keys().next().value!)
}
export function takePrefetched(key: string): WarmCopy | undefined {
  const copy = prefetched.get(key)
  prefetched.delete(key)
  return copy
}
export const prefetchedCount = () => prefetched.size
export const prefetchedStates = () => [...prefetched.values()].map(copy => copy.data)

// ---- what retained transcripts weigh (the memory log) ----

/** Values one group may visit per sample. A string costs one visit whatever its length. */
const MEASURE_NODES = 2_000
export interface PayloadTotals { threads: number; blocks: number; kb: number; partial: boolean }
/**
 * Totals of the transcripts in `states`: numbers only, nothing that names a thread. Copies sharing one block list
 * count once, also across calls given the same `seen`. `threads` and `blocks` are exact; `kb` is an estimate
 * (`estimateRetainedBytes`), and omits unvisited values when `partial`.
 */
export function measurePayloads(states: readonly ThreadState[], seen = new Set<Block[]>(), nodes = MEASURE_NODES): PayloadTotals {
  const budget = { nodes }
  let threads = 0, blocks = 0, bytes = 0
  for (const state of states) {
    if (!state.blocks.length || seen.has(state.blocks)) continue
    seen.add(state.blocks)
    threads++
    blocks += state.blocks.length
    bytes += estimateRetainedBytes(state, budget)
  }
  return { threads, blocks, kb: Math.round(bytes / 1024), partial: budget.nodes <= 0 }
}

/** The cursor each thread's cached copy (disk or prefetch) reflects, so prefetch skips threads that are current. */
const cachedSeq = new Map<string, number>()
export const cachedSeqOf = (key: string) => cachedSeq.get(key)
export function noteCachedSeq(key: string, seq: number) {
  cachedSeq.set(key, seq)
  if (cachedSeq.size > 512) cachedSeq.delete(cachedSeq.keys().next().value!)
}
export function forgetWarm(prefix?: string) {
  for (const map of [prefetched, cachedSeq] as Map<string, unknown>[])
    for (const key of [...map.keys()]) if (prefix === undefined || key.startsWith(prefix)) map.delete(key)
}

// ---- the delayed "Syncing" state per session ----

const syncing = new Map<string, SyncIndicator>()
const visible = new Set<string>()
const listeners = new Set<() => void>()
const notify = () => { for (const listener of listeners) listener() }
/** A load began with nothing to draw: the pane's loader shows after 400 ms and then stays at least 400 ms. */
export function startSyncing(key: string) {
  let indicator = syncing.get(key)
  if (!indicator) {
    indicator = createSyncIndicator({ onChange: shown => { if (shown) visible.add(key); else visible.delete(key); notify() } })
    syncing.set(key, indicator)
  }
  indicator.start()
}
export function stopSyncing(key: string) {
  syncing.get(key)?.stop()
}
export function disposeSyncing(key: string) {
  const indicator = syncing.get(key)
  if (!indicator) return
  indicator.dispose()
  syncing.delete(key)
  if (visible.delete(key)) notify()
}
export const isSyncingVisible = (key: string) => visible.has(key)
export function useSyncingVisible(key: string | null): boolean {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => !!key && visible.has(key))
}
