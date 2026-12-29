import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import {
  formatSwarmSteerPrompt,
  isSwarmToolName,
  supportsThreadSwarm,
  swarmHasWorking,
} from '../../../../packages/koko-client/src/swarm.ts'
import { toolLine } from '../../../../packages/koko-client/src/toolActivity.ts'
import { seedFromGet, type Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { Thread, ThreadSwarmSnapshot } from '../../../../packages/koko-client/src/types.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { getState, getThreadOpen, threadClientOrNull, threadSyncKey, useApp } from '../state.ts'

export interface SwarmEntry {
  swarm: ThreadSwarmSnapshot | null
  etag?: string
  loaded: boolean
  error: Error | null
}

const EMPTY: SwarmEntry = { swarm: null, loaded: false, error: null }
const MAX_CACHED_SWARMS = 24
const POLL_WORKING_MS = 1500
const POLL_IDLE_MS = 5000

interface Feed {
  key: string
  threadId: string
  machineId?: string
  entry: SwarmEntry
  listeners: Set<() => void>
  openCount: number
  timer: ReturnType<typeof setTimeout> | null
  inFlight: boolean
  pendingRefetch: boolean
  lastSeq: number | null
}

const feeds = new Map<string, Feed>()
const listenersByKey = new Map<string, Set<() => void>>()
let lruKeys: string[] = []

function touchLru(key: string) {
  lruKeys = lruKeys.filter((item) => item !== key)
  lruKeys.push(key)
  while (lruKeys.length > MAX_CACHED_SWARMS) {
    const oldest = lruKeys[0]!
    const feed = feeds.get(oldest)
    if (feed && (feed.listeners.size > 0 || feed.openCount > 0)) {
      lruKeys.shift()
      lruKeys.push(oldest)
      break
    }
    lruKeys.shift()
    stopTimer(feed)
    feeds.delete(oldest)
  }
}

function stopTimer(feed: Feed | undefined) {
  if (feed?.timer) {
    clearTimeout(feed.timer)
    feed.timer = null
  }
}

function emit(feed: Feed) {
  for (const listener of feed.listeners) listener()
  const extra = listenersByKey.get(feed.key)
  if (extra) for (const listener of extra) listener()
}

function getOrCreateFeed(threadId: string, machineId?: string): Feed {
  const key = threadSyncKey(threadId, machineId)
  let feed = feeds.get(key)
  if (!feed) {
    feed = {
      key,
      threadId,
      machineId,
      entry: EMPTY,
      listeners: new Set(),
      openCount: 0,
      timer: null,
      inFlight: false,
      pendingRefetch: false,
      lastSeq: null,
    }
    feeds.set(key, feed)
  } else {
    feed.machineId = machineId
  }
  touchLru(key)
  return feed
}

function shouldPoll(feed: Feed): boolean {
  if (!feed.listeners.size) return false
  if (feed.openCount > 0) return true
  return swarmHasWorking(feed.entry.swarm)
}

function scheduleNext(feed: Feed) {
  stopTimer(feed)
  if (!shouldPoll(feed)) return
  const delay = swarmHasWorking(feed.entry.swarm) ? POLL_WORKING_MS : POLL_IDLE_MS
  feed.timer = setTimeout(() => {
    feed.timer = null
    void fetchSwarm(feed)
  }, delay)
}

function eligibleClient(threadId: string, machineId?: string) {
  if (!activeEnvironment()) return null
  const client = threadClientOrNull(threadId, machineId)
  if (!client || !supportsThreadSwarm(client.info?.features)) return null
  return client
}

async function fetchSwarm(feed: Feed) {
  const client = eligibleClient(feed.threadId, feed.machineId)
  if (!client) {
    stopTimer(feed)
    return
  }
  if (feed.inFlight) {
    feed.pendingRefetch = true
    return
  }
  feed.inFlight = true
  feed.pendingRefetch = false
  try {
    const result = await client.call('threads.swarm.get', {
      thread_id: feed.threadId,
      ...(feed.entry.etag ? { etag: feed.entry.etag } : {}),
    })
    if (result.unchanged) {
      if (!feed.entry.loaded || feed.entry.error) {
        feed.entry = { ...feed.entry, loaded: true, error: null, etag: result.etag ?? feed.entry.etag }
        emit(feed)
      }
    } else {
      feed.entry = {
        swarm: result.swarm ?? null,
        etag: result.etag,
        loaded: true,
        error: null,
      }
      emit(feed)
    }
  } catch (e) {
    const error = asError(e)
    feed.entry = { ...feed.entry, loaded: true, error }
    emit(feed)
  } finally {
    feed.inFlight = false
    if (feed.pendingRefetch && feed.listeners.size > 0) {
      feed.pendingRefetch = false
      void fetchSwarm(feed)
    } else {
      scheduleNext(feed)
    }
  }
}

export function refreshSwarm(threadId: string, machineId?: string) {
  const feed = getOrCreateFeed(threadId, machineId)
  void fetchSwarm(feed)
}

export function hasSwarmActivity(thread: Thread | null | undefined, blocks: readonly Block[]): boolean {
  if (!thread || thread.provider.kind !== 'antigravity') return false
  if (thread.subagent?.agent_type === 'swarm') return true
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!
    if (block.kind === 'tool' && isSwarmToolName(block.call.name)) return true
    if (block.kind === 'runtime_task' && block.task.provider_type === 'swarm') return true
  }
  return false
}

export function readSwarmEntry(threadId: string | null | undefined, machineId?: string): SwarmEntry {
  if (!threadId) return EMPTY
  return feeds.get(threadSyncKey(threadId, machineId))?.entry ?? EMPTY
}

export function useSwarm(thread: Thread | null | undefined, { open = false }: { open?: boolean } = {}): SwarmEntry & { refresh: () => void; supported: boolean } {
  const machineId = useApp((s) => (s.selectedId === thread?.id ? s.selectedMachineId : undefined))
  const status = useApp((s) => s.status)
  const blocks = useApp((s) => (s.open.thread?.id === thread?.id ? s.open.blocks : EMPTY_BLOCKS))
  const supported = useMemo(() => {
    if (!thread || thread.provider.kind !== 'antigravity' || status !== 'open') return false
    return !!eligibleClient(thread.id, machineId)
  }, [thread, machineId, status])

  const key = thread ? threadSyncKey(thread.id, machineId) : null
  const transcriptHasSwarm = useMemo(() => hasSwarmActivity(thread, blocks), [thread, blocks])

  useEffect(() => {
    if (!thread || !supported) return
    const feed = getOrCreateFeed(thread.id, machineId)
    if (open) feed.openCount += 1
    const notify = () => {}
    feed.listeners.add(notify)
    void fetchSwarm(feed)
    return () => {
      feed.listeners.delete(notify)
      if (open) feed.openCount = Math.max(0, feed.openCount - 1)
      if (!feed.listeners.size) stopTimer(feed)
      else scheduleNext(feed)
    }
  }, [thread?.id, machineId, supported, open])

  useEffect(() => {
    if (!thread || !supported) return
    const feed = getOrCreateFeed(thread.id, machineId)
    if (feed.lastSeq === thread.last_seq) return
    const firstSeen = feed.lastSeq === null
    feed.lastSeq = thread.last_seq
    if (!firstSeen && (open || transcriptHasSwarm || !!feed.entry.swarm)) {
      void fetchSwarm(feed)
    }
  }, [thread?.id, thread?.last_seq, machineId, supported, open, transcriptHasSwarm])

  const entry = useSyncExternalStore(
    (listener) => {
      if (!key) return () => {}
      let set = listenersByKey.get(key)
      if (!set) listenersByKey.set(key, set = new Set())
      set.add(listener)
      return () => {
        set.delete(listener)
        if (!set.size) listenersByKey.delete(key)
      }
    },
    () => (key ? feeds.get(key)?.entry ?? EMPTY : EMPTY),
  )

  return {
    ...entry,
    supported,
    refresh: () => {
      if (!thread || !supported) return
      const currentMachine = getState().selectedId === thread.id ? getState().selectedMachineId : machineId
      refreshSwarm(thread.id, currentMachine)
    },
  }
}

const EMPTY_BLOCKS: readonly Block[] = []

export interface SwarmPeekStep {
  id: string
  kind: 'tool' | 'text' | 'error'
  text: string
  active: boolean
}

interface PeekCacheEntry {
  steps: SwarmPeekStep[]
  error: Error | null
  nonce?: number
}

const peekCache = new Map<string, PeekCacheEntry>()
const MAX_PEEK_CACHE = 48

function trimPeekCache() {
  while (peekCache.size > MAX_PEEK_CACHE) {
    const oldest = peekCache.keys().next().value
    if (oldest === undefined) break
    peekCache.delete(oldest)
  }
}

function snippet(value: string, max = 120): string {
  const line = value.split('\n').map((part) => part.trim()).find(Boolean) ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

function extractPeekSteps(blocks: readonly Block[]): SwarmPeekStep[] {
  const collected: SwarmPeekStep[] = []
  for (let i = blocks.length - 1; i >= 0 && collected.length < 4; i--) {
    const block = blocks[i]!
    if (block.kind === 'tool') {
      const line = toolLine(block.call, block.complete)
      const text = snippet(line.detail ? `${line.verb} ${line.detail}` : line.verb)
      if (!text) continue
      collected.push({
        id: block.id,
        kind: block.isError ? 'error' : 'tool',
        text,
        active: !block.complete,
      })
    } else if (block.kind === 'assistant') {
      const text = snippet(block.text)
      if (!text) continue
      collected.push({
        id: block.id,
        kind: 'text',
        text,
        active: !block.complete,
      })
    } else if (block.kind === 'notice' && block.level === 'error') {
      const text = snippet(block.text)
      if (!text) continue
      collected.push({
        id: block.id,
        kind: 'error',
        text,
        active: false,
      })
    }
  }
  return collected.reverse()
}

export function useWorkerPeek(
  threadId: string | null | undefined,
  machineId?: string,
  refreshNonce?: number,
): { steps: SwarmPeekStep[]; loading: boolean; error: Error | null } {
  const key = threadId ? threadSyncKey(threadId, machineId) : null
  const [state, setState] = useState<{ key: string | null; steps: SwarmPeekStep[]; loading: boolean; error: Error | null }>(() => {
    if (!key) return { key: null, steps: [], loading: false, error: null }
    const cached = peekCache.get(key)
    return cached
      ? { key, steps: cached.steps, loading: false, error: cached.error }
      : { key, steps: [], loading: true, error: null }
  })

  useEffect(() => {
    if (!threadId || !key) {
      setState({ key: null, steps: [], loading: false, error: null })
      return
    }
    const open = getThreadOpen(threadId)
    if (open?.thread?.id === threadId && open.blocks.length > 0) {
      const steps = extractPeekSteps(open.blocks)
      peekCache.set(key, { steps, error: null, nonce: refreshNonce })
      trimPeekCache()
      setState({ key, steps, loading: false, error: null })
      return
    }

    const client = threadClientOrNull(threadId, machineId)
    if (!client) {
      const cached = peekCache.get(key)
      setState({ key, steps: cached?.steps ?? [], loading: false, error: null })
      return
    }

    let cancelled = false
    const cached = peekCache.get(key)
    setState({
      key,
      steps: cached?.steps ?? [],
      loading: !cached,
      error: null,
    })

    void client
      .call('threads.get', {
        thread_id: threadId,
        transcript_limit: 24,
        include_tool_output: false,
      })
      .then((res) => {
        if (cancelled) return
        const seeded = seedFromGet(res)
        const steps = extractPeekSteps(seeded.blocks)
        peekCache.set(key, { steps, error: null, nonce: refreshNonce })
        trimPeekCache()
        setState({ key, steps, loading: false, error: null })
      })
      .catch((e) => {
        if (cancelled) return
        const error = asError(e)
        const prev = peekCache.get(key)?.steps ?? []
        peekCache.set(key, { steps: prev, error, nonce: refreshNonce })
        trimPeekCache()
        setState({ key, steps: prev, loading: false, error })
      })

    return () => {
      cancelled = true
    }
  }, [threadId, key, machineId, refreshNonce])

  if (!key || state.key !== key) {
    const cached = key ? peekCache.get(key) : undefined
    return cached
      ? { steps: cached.steps, loading: false, error: cached.error }
      : { steps: [], loading: !!key, error: null }
  }
  return { steps: state.steps, loading: state.loading, error: state.error }
}

export async function sendSwarmSteer(
  ownerId: string,
  targetMember: string | null | undefined,
  rawText: string,
  machineId?: string,
): Promise<{ sent: boolean; queued: boolean }> {
  const body = formatSwarmSteerPrompt(targetMember, rawText)
  if (!body) return { sent: false, queued: false }
  const client = threadClientOrNull(ownerId, machineId)
  if (!client) throw new Error('This thread machine is disconnected.')
  const message = { parts: [{ type: 'text' as const, text: body }] }
  const current = getState().threads.find((t) => t.id === ownerId && t.machineId === machineId)
    ?? (getThreadOpen(ownerId)?.thread?.id === ownerId ? getThreadOpen(ownerId)?.thread : undefined)
  const queued = current?.status === 'running' || current?.status === 'awaiting-approval'
  if (queued) {
    await client.call('queue.add', { id: crypto.randomUUID(), thread_id: ownerId, message })
  } else {
    await client.call('threads.send', { thread_id: ownerId, message })
  }
  refreshSwarm(ownerId, machineId)
  return { sent: true, queued }
}
