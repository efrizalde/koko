// Transient provider startup/wake-up progress (`threads.session_progress`),
// keyed by thread id and tagged with its source machine so disconnects clear
// only that machine's entries.
import { useSyncExternalStore } from 'react'
import { isThreadsSessionProgress } from '../../../../packages/koko-client/src/sessionProgress.ts'
import {
  THREADS_SESSION_PROGRESS_NOTIFICATION,
  type ThreadId,
  type ThreadsSessionProgress,
} from '../../../../packages/koko-client/src/types.ts'
import { machineHub } from '../machines/index.ts'
import { localClient } from '../state.ts'

interface Entry {
  source: string
  progress: ThreadsSessionProgress
}

let entries: Record<ThreadId, Entry> = {}
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

export function applySessionProgress(next: ThreadsSessionProgress, source = 'local') {
  const existing = entries[next.thread_id]
  if (next.finished) {
    if (!existing) return
    if (existing.progress.turn_id !== next.turn_id) return
    const { [next.thread_id]: _cleared, ...rest } = entries
    entries = rest
    emit()
    return
  }
  entries = { ...entries, [next.thread_id]: { source, progress: { ...next } } }
  emit()
}

export function clearSessionProgress(source?: string) {
  if (source === undefined) {
    if (Object.keys(entries).length === 0) return
    entries = {}
    emit()
    return
  }
  let changed = false
  const next: Record<ThreadId, Entry> = {}
  for (const [threadId, entry] of Object.entries(entries)) {
    if (entry.source === source) changed = true
    else next[threadId] = entry
  }
  if (!changed) return
  entries = next
  emit()
}

/** Follow `threads.session_progress` on the local daemon and connected remote machines (`nav/live.ts`). */
export function followSessionProgress(): () => void {
  const local = localClient()
  const localStops: (() => void)[] = []
  if (local) {
    localStops.push(
      local.onNotification(THREADS_SESSION_PROGRESS_NOTIFICATION, (params) => {
        if (localClient() !== local) return
        if (isThreadsSessionProgress(params)) applySessionProgress(params, 'local')
      }),
      local.onStatus((status) => {
        if (status !== 'open' && localClient() === local) clearSessionProgress('local')
      }),
    )
  }

  const hub = machineHub()
  const remoteSubs = new Map<string, (() => void)[]>()
  const sync = () => {
    const ids = new Set(
      hub
        .connections()
        .map((connection) => connection.record.machineId)
        .filter((id) => id !== hub.localMachineId),
    )
    for (const [id, stops] of remoteSubs) {
      if (ids.has(id)) continue
      for (const stop of stops) stop()
      remoteSubs.delete(id)
      clearSessionProgress(id)
    }
    for (const id of ids) {
      if (remoteSubs.has(id)) continue
      const handle = hub.set.handleFor(id)
      remoteSubs.set(id, [
        handle.onNotification(THREADS_SESSION_PROGRESS_NOTIFICATION, (params) => {
          if (isThreadsSessionProgress(params)) applySessionProgress(params, id)
        }),
        handle.onStatus((status) => {
          if (status !== 'open') clearSessionProgress(id)
        }),
      ])
    }
  }
  sync()
  const offMachines = hub.onMachinesChanged(sync)

  return () => {
    offMachines()
    for (const stop of localStops) stop()
    for (const [id, stops] of remoteSubs) {
      for (const stop of stops) stop()
      clearSessionProgress(id)
    }
    remoteSubs.clear()
    clearSessionProgress('local')
  }
}

export const getSessionProgress = (threadId: ThreadId | null | undefined): ThreadsSessionProgress | undefined =>
  threadId ? entries[threadId]?.progress : undefined

export function useSessionProgress(threadId: ThreadId | null | undefined): ThreadsSessionProgress | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    () => getSessionProgress(threadId),
  )
}
