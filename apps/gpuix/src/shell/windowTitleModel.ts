// The pure half of status in the window title (`windowTitle.ts` wires it to
// the open thread and the native title). Off unless the user turns it on:
// a window title shows in taskbars, task switchers, and screen shares, so
// naming the open thread there is the user's call, never a default. While
// on, the title prefixes the open thread's status, then the thread and its
// project, ahead of the usual "<machine> · Koko". The prefix clears when
// the turn ends, when no thread is open, and when the toggle goes off.

export type WindowTitleStatus = 'Working' | 'Needs approval' | 'Needs your input'

export const normalizeWindowTitleStatusEnabled = (value: unknown): boolean =>
  typeof value === 'boolean' ? value : false

/**
 * The status worth prefixing, or null when the title stays plain. A settled
 * thread never prefixes, even if a pending request list is stale: the turn
 * ending is what clears the title. Approval outranks a question when both
 * wait, since the approval is the one blocking a tool call.
 */
export function windowTitleStatus(input: {
  threadStatus?: string | null
  pendingApprovals?: number
  pendingQuestions?: number
}): WindowTitleStatus | null {
  if (input.threadStatus !== 'running' && input.threadStatus !== 'awaiting-approval') return null
  if (input.threadStatus === 'awaiting-approval' || (input.pendingApprovals ?? 0) > 0) return 'Needs approval'
  if ((input.pendingQuestions ?? 0) > 0) return 'Needs your input'
  return 'Working'
}

const clean = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim()

export function composeWindowTitle(input: {
  machine: string
  enabled: boolean
  status: WindowTitleStatus | null
  threadTitle?: string | null
  projectName?: string | null
}): string {
  const machine = clean(input.machine)
  const base = machine ? `${machine} · Koko` : 'Koko'
  if (!input.enabled || !input.status) return base
  const parts = [input.status, clean(input.threadTitle) || 'Untitled']
  const project = clean(input.projectName)
  if (project) parts.push(project)
  parts.push(base)
  return parts.join(' · ')
}

export interface WindowTitleWatcherDeps {
  /** The title the window should carry right now. */
  title: () => string
  apply: (title: string) => void
  /** Fires when the open thread or its status may have changed. Returns an unsubscribe. */
  subscribe: (listener: () => void) => () => void
  /** Fires when the toggle changes. Returns an unsubscribe. */
  subscribeEnabled: (listener: () => void) => () => void
}

/**
 * Keeps the native title in step, applying only when it actually moved:
 * state changes arrive in bursts while a turn streams, and the title is
 * not part of that stream.
 */
export function createWindowTitleWatcher(deps: WindowTitleWatcherDeps) {
  let applied: string | null = null
  const refresh = () => {
    const title = deps.title()
    if (title === applied) return
    applied = title
    deps.apply(title)
  }
  const stops = [deps.subscribe(refresh), deps.subscribeEnabled(refresh)]
  refresh()
  return {
    refresh,
    stop() { for (const stop of stops) stop() },
  }
}

