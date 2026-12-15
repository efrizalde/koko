// Which terminals claim attention (#115): a long shell command that
// finished, a program that exited, or sustained output that went quiet.
// Pure and clock-fed so the thresholds are testable; `notify.ts` wires it to
// the daemon's `terminal.activity` reports, the tab strip, and the OS
// notification service. Nothing here ever sees output text, only the byte
// counts the daemon reports, so a notice can name the terminal and its exit
// code and nothing else.
//
// The thresholds are deliberately conservative. A shell command the shell
// itself reports must run half a minute before it is news, so `ls` and `cd`
// stay silent however they end. Output with no shell report (a server
// settling, a spinner stopping) must span twenty seconds and half a
// kilobyte, then stay quiet for ten, and it speaks once per episode: a
// chatty program that never goes quiet never speaks at all.

/** A shell-reported command shorter than this is never announced. */
export const COMMAND_MIN_MS = 30_000
/** Output must span at least this long to count as sustained. */
export const SUSTAINED_MS = 20_000
/** …and carry at least this many bytes, so a ticking prompt stays silent. */
export const SUSTAINED_BYTES = 512
/** Sustained output quiet for this long looks finished. */
export const QUIET_MS = 10_000

export type TerminalOutcome = 'done' | 'failed' | 'idle'

export interface TerminalNotice {
  /** The caller's key for the terminal (machine and terminal id). */
  key: string
  kind: 'command' | 'exit' | 'quiet'
  outcome: TerminalOutcome
  exitCode: number | null
}

interface Episode { first: number; last: number; bytes: number }
interface Unseen { outcome: TerminalOutcome; exitCode: number | null }

export class TerminalAttention {
  private episodes = new Map<string, Episode>()
  private unseen = new Map<string, Unseen>()
  private listeners = new Set<() => void>()
  /** Bumped whenever the unseen set changes, for `useSyncExternalStore`. */
  version = 0

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private changed() {
    this.version++
    for (const listener of this.listeners) listener()
  }

  /** The marker a tab carries until it is viewed, if any. */
  unseenFor(key: string): Unseen | undefined {
    return this.unseen.get(key)
  }

  /** Output was written. Heartbeats arrive at most once a second. */
  output(key: string, bytes: number, now: number) {
    const episode = this.episodes.get(key)
    if (!episode || now - episode.last >= QUIET_MS) {
      // A gap longer than the quiet window starts a new episode, so a
      // program that logs every quarter minute never accumulates a span.
      this.episodes.set(key, { first: now, last: now, bytes })
    } else {
      episode.last = now
      episode.bytes += bytes
    }
  }

  /** A shell command finished. Short ones clear the episode silently, so
   * the quiet rule cannot announce what the shell already settled. */
  commandFinished(key: string, exitCode: number | null, durationMs: number): TerminalNotice | null {
    this.episodes.delete(key)
    if (durationMs < COMMAND_MIN_MS) return null
    return this.announce(key, 'command', exitCode)
  }

  /** The terminal's program exited on its own. Always news: the tab is
   * about to show an ended terminal whether it ran for a second or a day. */
  exited(key: string, exitCode: number | null): TerminalNotice {
    this.episodes.delete(key)
    return this.announce(key, 'exit', exitCode)
  }

  private announce(key: string, kind: 'command' | 'exit', exitCode: number | null): TerminalNotice {
    const outcome: TerminalOutcome = exitCode != null && exitCode !== 0 ? 'failed' : 'done'
    this.unseen.set(key, { outcome, exitCode })
    this.changed()
    return { key, kind, outcome, exitCode }
  }

  /** The quiet check, run on a timer. `viewing` holds the keys the reader is
   * looking at right now: those settle silently. Returns the notices to
   * deliver, at most one per episode. */
  tick(now: number, viewing: ReadonlySet<string>): TerminalNotice[] {
    const notices: TerminalNotice[] = []
    for (const [key, episode] of [...this.episodes]) {
      if (now - episode.last < QUIET_MS) continue
      this.episodes.delete(key)
      if (viewing.has(key)) continue
      if (episode.last - episode.first < SUSTAINED_MS || episode.bytes < SUSTAINED_BYTES) continue
      this.unseen.set(key, { outcome: 'idle', exitCode: null })
      notices.push({ key, kind: 'quiet', outcome: 'idle', exitCode: null })
    }
    if (notices.length) this.changed()
    return notices
  }

  /** The reader is looking at this terminal: its marker clears. The output
   * episode keeps its span, so switching away mid-build still announces
   * the finish; the tick's viewing set settles a quiet episode silently. */
  viewed(key: string) {
    if (this.unseen.delete(key)) this.changed()
  }

  /** The tab is gone (closed, or its thread forgotten): forget the rest. */
  forget(key: string) {
    this.episodes.delete(key)
    if (this.unseen.delete(key)) this.changed()
  }

  /** Forget every key the caller no longer knows. */
  retain(keys: ReadonlySet<string>) {
    for (const key of [...this.episodes.keys()]) if (!keys.has(key)) this.episodes.delete(key)
    let changed = false
    for (const key of [...this.unseen.keys()]) if (!keys.has(key)) changed = this.unseen.delete(key) || changed
    if (changed) this.changed()
  }
}

/** What a notice says: the terminal's name and its outcome, never output. */
export function terminalNoticeText(notice: TerminalNotice, name: string): { title: string; body: string } {
  const failed = notice.exitCode != null && notice.exitCode !== 0
  const body = notice.kind === 'quiet'
    ? 'Output stopped. It may have finished.'
    : notice.kind === 'command'
      ? failed ? `Command failed with exit code ${notice.exitCode}.` : 'Command finished.'
      : failed ? `Failed with exit code ${notice.exitCode}.` : notice.exitCode == null ? 'Exited.' : 'Finished.'
  return { title: name, body }
}

/** The tab strip's marker word for an unseen outcome. Short, like the
 * Done/Failed a finished child-thread tab already carries. */
export function terminalMarker(outcome: TerminalOutcome): string {
  return outcome === 'failed' ? 'Failed' : outcome === 'idle' ? 'Idle' : 'Done'
}

/** The one tracker the app shares: `notify.ts` feeds it, the tab strips read its markers. */
export const terminalAttention = new TerminalAttention()
