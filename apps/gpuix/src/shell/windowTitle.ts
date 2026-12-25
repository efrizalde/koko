// Status in the window title (#37): the opt-in half next to spoken status.
// The toggle is a per-device preference (`platform/prefs.ts`), like the
// badge count, and defaults off because titles are visible in taskbars,
// task switchers, and screen shares. `KOKO_WINDOW_TITLE_STATUS` pins it for
// tests and captures (read once, never written).
//
// What the title says is in `windowTitleModel.ts`. This file follows the
// focused pane's open thread: switching threads, a turn settling, or the
// toggle going off all land back on the plain "<machine> · Koko".
import { useSyncExternalStore } from 'react'
import { readPref, writePref } from '../platform/prefs.ts'
import { getState, subscribe } from '../state.ts'
import { composeWindowTitle, createWindowTitleWatcher, normalizeWindowTitleStatusEnabled, windowTitleStatus } from './windowTitleModel.ts'

export { composeWindowTitle, createWindowTitleWatcher, normalizeWindowTitleStatusEnabled, windowTitleStatus, type WindowTitleStatus, type WindowTitleWatcherDeps } from './windowTitleModel.ts'

const KEY = 'windowTitle.status'

const PIN = process.env.KOKO_WINDOW_TITLE_STATUS !== undefined ? process.env.KOKO_WINDOW_TITLE_STATUS !== '0' : null
let enabled = PIN ?? normalizeWindowTitleStatusEnabled(readPref<unknown>(KEY, false))
const listeners = new Set<() => void>()
const emit = () => { for (const listener of [...listeners]) listener() }

export const windowTitleStatusEnabled = (): boolean => enabled

export function setWindowTitleStatusEnabled(next: boolean) {
  if (PIN === null) writePref(KEY, next)
  if (next === enabled) return
  enabled = next
  emit()
}

export function useWindowTitleStatusEnabled(): boolean {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => enabled,
  )
}

/** The title for the focused pane's open thread, plain when nothing prefixes. */
export function currentWindowTitle(machine: string): string {
  const state = getState()
  const thread = state.open.thread
  // A stale open thread mid-switch names nothing: only the selected one counts.
  const open = thread && state.selectedId === thread.id ? thread : null
  const listed = open ? state.threads.find((t) => t.id === open.id && t.machineId === state.selectedMachineId) : undefined
  // The listed row carries the merged project row for another machine's
  // thread; the open thread's own project id matches only its own machine.
  const projectId = listed?.project_id ?? open?.project_id
  return composeWindowTitle({
    machine,
    enabled,
    status: open ? windowTitleStatus({
      threadStatus: open.status,
      pendingApprovals: state.open.pendingApprovals.length,
      pendingQuestions: state.open.pendingQuestions?.length ?? 0,
    }) : null,
    threadTitle: open?.title,
    projectName: projectId ? state.projects.find((p) => p.id === projectId)?.name : null,
  })
}

let watcher: ReturnType<typeof createWindowTitleWatcher> | null = null

/** Follow the open thread onto the window title. Called once with the window, from `windows/window.ts`. */
export function startWindowTitleStatus(apply: (title: string) => void, machine: () => string) {
  if (watcher) return
  watcher = createWindowTitleWatcher({
    title: () => currentWindowTitle(machine()),
    apply,
    subscribe,
    subscribeEnabled: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  })
}
