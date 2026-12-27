// How long an interactive app card stays alive after it leaves the screen, and the small state machines that keep
// that grace honest: a deadline set by the first departure is never extended by a later one, a signal captured in
// an earlier round cannot end a later round, and a consent question raised while the app is hidden waits in line
// instead of being answered (or dropped) unseen.

/** Why the card left the screen: scrolled away (or another figure took its live slot), or the chat/window hid. */
export type AppRetainReason = 'scroll' | 'hidden'

/** Scrolling back within this window shows the same live app; past it the app reloads as it always did. */
export const APP_SCROLL_GRACE_MS = 10_000
/** Hiding the chat or the window keeps the app for as long as an agent visual stays warm. */
export const APP_HIDDEN_GRACE_MS = 60_000

export const appGraceMs = (reason: AppRetainReason) => (reason === 'hidden' ? APP_HIDDEN_GRACE_MS : APP_SCROLL_GRACE_MS)

/**
 * One app's retention rounds. `begin` starts a round only when none is running, so hiding the chat after a
 * scroll-away keeps the scroll-away deadline instead of extending it. `resume` ends the round. Every transition
 * moves `round` on, so a completion captured before it (an expiry timer, a teardown finishing late) can check
 * `isCurrent` and stand down instead of destroying the app a newer round is keeping.
 */
export class AppRetention {
  round = 0
  /** When the running round expires, or null while the app is on screen. */
  deadline: number | null = null

  get retained() { return this.deadline !== null }

  /** Start retaining for `reason`; returns the round and deadline, or null when a round is already running. */
  begin(reason: AppRetainReason, now: number): { round: number; deadline: number } | null {
    if (this.deadline !== null) return null
    this.round += 1
    this.deadline = now + appGraceMs(reason)
    return { round: this.round, deadline: this.deadline }
  }

  /** The app is back on screen: the round ends and anything captured during it is stale. */
  resume() {
    if (this.deadline === null) return
    this.deadline = null
    this.round += 1
  }

  /** Whether a signal captured in `round` may still act. */
  isCurrent(round: number) { return round === this.round }
}

interface QueuedAsk<T> {
  seq: number
  request: T
  resolve: (yes: boolean | undefined) => void
}

/**
 * Consent questions in the order the app asked them. Only the head is ever shown, and only by a card that is on
 * screen, so a question raised while the app is retained waits for the person instead of being answered for a
 * hidden app. Ending the app settles everything still waiting as unanswered, so no request hangs on a destroyed
 * document and none is taken for the person's own no.
 */
export class AppAskQueue<T> {
  private queue: QueuedAsk<T>[] = []
  private nextSeq = 1
  /** The question waiting for the person, if any. */
  current: QueuedAsk<T> | null = null

  constructor(private onChange: () => void) {}

  ask(request: T): Promise<boolean | undefined> {
    return new Promise<boolean | undefined>(resolve => {
      this.queue.push({ seq: this.nextSeq++, request, resolve })
      this.promote()
    })
  }

  /** The person's answer to question `seq`; the next waiting question takes its place. A second answer to the same
   *  question (a dialog button answers, then its closing does) is ignored, never passed on to the next one. */
  answer(seq: number, yes: boolean) {
    const current = this.current
    if (current?.seq !== seq) return
    this.current = null
    current.resolve(yes)
    this.promote()
  }

  /** The app is ending: every waiting question ends unanswered. */
  dropAll() {
    const waiting = [...(this.current ? [this.current] : []), ...this.queue]
    this.current = null
    this.queue = []
    for (const ask of waiting) ask.resolve(undefined)
    if (waiting.length) this.onChange()
  }

  private promote() {
    if (!this.current) this.current = this.queue.shift() ?? null
    this.onChange()
  }
}
