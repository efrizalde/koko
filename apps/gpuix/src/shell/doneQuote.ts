// Done-announcement quotes: a settled turn's announcement carries the first
// line of its last reply. The reply text usually lands before the completion;
// when it lands a moment after, the announcement waits briefly (bounded) for
// it. A newer turn or an archive supersedes a waiting announcement entirely.
// Failure and approval announcements never pass through here, so they are
// never delayed.

import { DONE_GENERIC_BODY, firstLineQuote } from '../../../../packages/koko-client/src/notificationQuote.ts'
import type { ThreadId } from '../../../../packages/koko-client/src/types.ts'

/** How long a done announcement waits for its turn's reply text before quoting the generic line. */
export const DONE_REPLY_WAIT_MS = 3000

type Pending = {
  terminalMessageId: string | null
  turnStartSeq: number
  timer: ReturnType<typeof setTimeout>
  deliver: (body: string) => void
}

export class DoneQuotes {
  private lastReply = new Map<ThreadId, { messageId: string; text: string; seq: number }>()
  private turnStartedSeq = new Map<ThreadId, number>()
  private pending = new Map<ThreadId, Pending>()

  constructor(private waitMs: number = DONE_REPLY_WAIT_MS) {}

  /** A completed main-agent reply: remembered, and it settles a waiting announcement for its turn. */
  reply(threadId: ThreadId, messageId: string, text: string, seq: number) {
    this.lastReply.set(threadId, { messageId, text, seq })
    const pending = this.pending.get(threadId)
    if (!pending) return
    const matches = pending.terminalMessageId !== null
      ? pending.terminalMessageId === messageId
      : seq > pending.turnStartSeq
    if (!matches) return
    this.cancel(threadId)
    pending.deliver(firstLineQuote(text) ?? DONE_GENERIC_BODY)
  }

  /** A newer turn supersedes a waiting announcement: it sends nothing. */
  turnStarted(threadId: ThreadId, seq: number) {
    this.turnStartedSeq.set(threadId, seq)
    this.cancel(threadId)
  }

  /** An archived thread's waiting announcement sends nothing. */
  archived(threadId: ThreadId) {
    this.cancel(threadId)
  }

  /**
   * A turn settled: deliver its quote now when the reply text is already in,
   * else wait briefly for it and fall back to the generic line. The quote
   * never borrows an earlier turn's reply.
   */
  completed(threadId: ThreadId, terminalMessageId: string | null, deliver: (body: string) => void) {
    const turnStartSeq = this.turnStartedSeq.get(threadId) ?? -1
    const seen = this.lastReply.get(threadId)
    const seenText = seen && (terminalMessageId !== null ? seen.messageId === terminalMessageId : seen.seq > turnStartSeq)
      ? seen.text
      : undefined
    if (seenText !== undefined) {
      deliver(firstLineQuote(seenText) ?? DONE_GENERIC_BODY)
      return
    }
    this.cancel(threadId)
    const timer = setTimeout(() => {
      this.pending.delete(threadId)
      deliver(DONE_GENERIC_BODY)
    }, this.waitMs)
    this.pending.set(threadId, { terminalMessageId, turnStartSeq, timer, deliver })
  }

  dispose() {
    for (const pending of this.pending.values()) clearTimeout(pending.timer)
    this.pending.clear()
  }

  private cancel(threadId: ThreadId) {
    const pending = this.pending.get(threadId)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pending.delete(threadId)
  }
}
