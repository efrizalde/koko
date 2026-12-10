// Terminal activity episodes: when a terminal deserves a "finished" notice.
//
// A terminal's output arrives as a stream of chunks. An episode is one busy
// stretch: it starts at the first output (or at the Enter that launched a
// command, so a silent ten-minute build still counts) and ends when the
// output has been quiet for a while or the program exits. An episode only
// earns a quiet notice when the busy stretch was sustained, so `ls` and `cd`
// stay silent, and each episode notifies at most once: a chatty server that
// pauses earns one notice, then must stay busy for a whole new sustained
// stretch before it can earn another.
//
// This module is pure bookkeeping with an injected clock; `watch.ts` feeds it
// daemon notifications and turns its decisions into system notifications,
// toasts and tab markers. Nothing here ever sees output text, only timing,
// so a notice can never carry command output.

/** Busy span an episode must reach before its quiet ending is worth a notice. */
export const SUSTAINED_MS = 10_000
/** Silence after the last output before an episode counts as finished. */
export const QUIET_MS = 5_000

export type TerminalNotice =
  | { kind: 'quiet'; terminalId: string }
  | { kind: 'exited'; terminalId: string; exitCode: number | null; failed: boolean }

interface Episode {
  /** When the busy stretch began: the launching Enter, else the first output. */
  startedAt: number
  /** Last output chunk of the stretch, or null while a launched command has printed nothing. */
  lastOutputAt: number | null
  /** Output chunks seen; an episode with none never earns a quiet notice. */
  outputs: number
}

interface Tracked {
  episode: Episode | null
  /** The user closed this terminal themselves: its exit is theirs, not news. */
  userClosed: boolean
  /** The program already exited; later exit reports are duplicates. */
  exited: boolean
}

export interface ActivityTracker {
  /** The user pressed Enter in this terminal: a command may be starting. */
  noteInput(terminalId: string, now: number): void
  noteOutput(terminalId: string, now: number): void
  /** Episodes whose quiet window has elapsed at `now`; each is consumed as it is reported. */
  checkQuiet(now: number): TerminalNotice[]
  /** The terminal's program exited. Null when the exit is not news (user-closed, or already reported). */
  noteExit(terminalId: string, exitCode: number | null, now: number): TerminalNotice | null
  /** The user closed the terminal themselves; suppress its exit notice. */
  markUserClosed(terminalId: string): void
  /** True once an exit has been reported for this terminal. */
  hasExited(terminalId: string): boolean
  /** Forget a terminal entirely (its tab is gone and the daemon no longer lists it). */
  forget(terminalId: string): void
  /** Whether any episode is in flight (the watcher only ticks while one is). */
  busy(): boolean
}

export function createActivityTracker(options: { sustainedMs?: number; quietMs?: number } = {}): ActivityTracker {
  const sustainedMs = options.sustainedMs ?? SUSTAINED_MS
  const quietMs = options.quietMs ?? QUIET_MS
  const tracked = new Map<string, Tracked>()
  const of = (terminalId: string): Tracked => {
    let entry = tracked.get(terminalId)
    if (!entry) { entry = { episode: null, userClosed: false, exited: false }; tracked.set(terminalId, entry) }
    return entry
  }
  return {
    noteInput(terminalId, now) {
      const entry = of(terminalId)
      if (entry.exited) return
      // A fresh Enter starts the stretch only when nothing is busy yet; typing
      // into a running program (a pager, a REPL) must not restart its clock.
      entry.episode ??= { startedAt: now, lastOutputAt: null, outputs: 0 }
    },
    noteOutput(terminalId, now) {
      const entry = of(terminalId)
      if (entry.exited) return
      const episode = entry.episode ??= { startedAt: now, lastOutputAt: null, outputs: 0 }
      episode.lastOutputAt = now
      episode.outputs++
    },
    checkQuiet(now) {
      const notices: TerminalNotice[] = []
      for (const [terminalId, entry] of tracked) {
        const episode = entry.episode
        if (!episode || episode.lastOutputAt === null) continue
        if (now - episode.lastOutputAt < quietMs) continue
        // The stretch is over either way; it earns a notice only when it was
        // sustained. Consuming short stretches here keeps `ls` silent forever.
        entry.episode = null
        if (episode.lastOutputAt - episode.startedAt >= sustainedMs) notices.push({ kind: 'quiet', terminalId })
      }
      return notices
    },
    noteExit(terminalId, exitCode, _now) {
      const entry = of(terminalId)
      if (entry.exited) return null
      entry.exited = true
      entry.episode = null
      if (entry.userClosed) return null
      return { kind: 'exited', terminalId, exitCode, failed: exitCode !== null && exitCode !== 0 }
    },
    markUserClosed(terminalId) {
      const entry = of(terminalId)
      // A close that follows the program's own exit (the tab closing itself)
      // is not the user closing a live terminal.
      if (entry.exited) return
      entry.userClosed = true
      // Closing stops the output too: without this, the silence after a
      // user-closed build would earn the quiet notice the close should prevent.
      entry.episode = null
    },
    hasExited: (terminalId) => tracked.get(terminalId)?.exited ?? false,
    forget: (terminalId) => { tracked.delete(terminalId) },
    busy: () => [...tracked.values()].some((entry) => entry.episode !== null),
  }
}

/** What an unseen finished/failed terminal shows in its tab until it is viewed. */
export interface TerminalAttention { outcome: 'finished' | 'failed' | 'quiet'; exitCode: number | null }

const attention = new Map<string, TerminalAttention>()
const attentionListeners = new Set<() => void>()
const emitAttention = () => { for (const listener of attentionListeners) listener() }

export function markTerminalAttention(terminalId: string, value: TerminalAttention) {
  const old = attention.get(terminalId)
  if (old?.outcome === value.outcome && old.exitCode === value.exitCode) return
  attention.set(terminalId, value)
  emitAttention()
}

/** The terminal was viewed (or is gone): its marker has done its job. */
export function clearTerminalAttention(terminalId: string) {
  if (attention.delete(terminalId)) emitAttention()
}

export const terminalAttentionOf = (terminalId: string): TerminalAttention | undefined => attention.get(terminalId)

export function subscribeTerminalAttention(listener: () => void): () => void {
  attentionListeners.add(listener)
  return () => { attentionListeners.delete(listener) }
}

/** The one line a notice carries under the terminal's name. Name and exit code only, never output. */
export function terminalNoticeBody(notice: TerminalNotice): string {
  if (notice.kind === 'quiet') return 'Looks finished'
  if (notice.failed) return `Failed with exit code ${notice.exitCode}`
  return 'Finished'
}

/** The tracker the app shares: screens feed it input, the watcher feeds it output and exits. */
export const terminalActivity = createActivityTracker()

/**
 * Terminals whose `Screen` is mounted. A screen owns its terminal's daemon
 * subscription (the daemon keeps one per connection), so the watcher must
 * not subscribe over it; it still hears the output the screen's subscription
 * delivers, and takes the subscription back when the screen unmounts.
 */
const screened = new Set<string>()
const screenedListeners = new Set<() => void>()

export function registerScreenedTerminal(terminalId: string): () => void {
  screened.add(terminalId)
  for (const listener of screenedListeners) listener()
  return () => {
    if (screened.delete(terminalId)) for (const listener of screenedListeners) listener()
  }
}

export const isTerminalScreened = (terminalId: string): boolean => screened.has(terminalId)

export function subscribeScreenedTerminals(listener: () => void): () => void {
  screenedListeners.add(listener)
  return () => { screenedListeners.delete(listener) }
}

/** The tooltip suffix a marked tab carries, naming the unseen outcome. */
export function terminalAttentionLabel(value: TerminalAttention): string {
  if (value.outcome === 'failed') return `failed with exit code ${value.exitCode}, not yet viewed`
  if (value.outcome === 'quiet') return 'looks finished, not yet viewed'
  return 'finished, not yet viewed'
}
