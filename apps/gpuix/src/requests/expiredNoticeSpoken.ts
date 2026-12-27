// Spoken lines for the expired-answers notice. The notice itself mounts with
// its words and leaves as soon as Restore or Dismiss clears the drafts, so it
// cannot be the live region: announcers in each request stack stay mounted
// while a thread is open and deliver lines from this queue instead. One
// announcer claims its thread's head line, so the same thread in two panes speaks it
// once. An owner that leaves before delivery releases the claim for the
// remaining or returning pane; a delivered line is finished, never repeated.
// Identity follows the saved drafts themselves, keyed by approval id, so the
// spoken claim can never split from the notice it names.
export type ExpiredNoticeLine = { id: number; text: string }

type QueuedLine = ExpiredNoticeLine & { threadId: string; owner?: symbol; delivered?: boolean }

let queue: QueuedLine[] = []
let nextId = 1
let version = 0
const claimed = new Set<string>()
const actions = new Set<string>()
const listeners = new Set<() => void>()

function publish() {
  version++
  listeners.forEach((listener) => listener())
}

export function subscribeExpiredNoticeSpoken(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function expiredNoticeSpokenVersion(): number {
  return version
}

/** The notice's title and hint, exactly as shown. */
export function expiredNoticeLine(input: { pendingOnly: boolean; count: number }): string {
  if (input.pendingOnly) return 'Your typed answer is saved. Restore them into the composer to review and send.'
  const title = input.count > 1 ? 'Some questions expired.' : 'A question expired.'
  return `${title} Your typed answers are saved. Restore them into the composer to review and send.`
}

const noticeKey = (keys: readonly string[]) => JSON.stringify([...keys].sort())

/** Offer the notice once per saved-draft set. A later expiry joining the same
 * notice is a new set, so its updated title speaks; returning to a set that
 * already spoke stays silent. */
export function offerExpiredNotice(threadId: string, keys: readonly string[], pendingOnly: boolean): boolean {
  const signature = `notice:${threadId}:${pendingOnly ? 'pending' : 'expired'}:${noticeKey(keys)}`
  if (claimed.has(signature)) return false
  claimed.add(signature)
  queue = [...queue, { id: nextId++, threadId, text: expiredNoticeLine({ pendingOnly, count: keys.length }) }]
  publish()
  return true
}

/** Claim Restore or Dismiss for one draft set, synchronously, so two panes
 * cannot restore and dismiss the same answers in the same tick. */
export function beginExpiredNoticeAction(keys: readonly string[]): boolean {
  const signature = noticeKey(keys)
  if (actions.has(signature)) return false
  actions.add(signature)
  return true
}

/** A restore no composer took releases the claim, so a later press can retry. */
export function releaseExpiredNoticeAction(keys: readonly string[]) {
  actions.delete(noticeKey(keys))
}

/** Queue a Restore or Dismiss result. Every explicit press is a fresh line,
 * so a repeated failed restore speaks again with the same words. */
export function offerExpiredNoticeResult(threadId: string, text: string) {
  queue = [...queue, { id: nextId++, threadId, text }]
  publish()
}

/** The head line for this announcer, claimed on first read. */
export function claimExpiredNoticeLine(owner: symbol, threadId: string): ExpiredNoticeLine | null {
  const head = queue.find((line) => line.threadId === threadId)
  if (!head || (head.owner && head.owner !== owner)) return null
  if (!head.owner) {
    head.owner = owner
    publish()
  }
  return head
}

/** The owner left. An undelivered line goes back for another pane; a line
 * already set in the live region is done and leaves the queue. */
export function releaseExpiredNoticeLine(owner: symbol, id: number) {
  const head = queue.find((line) => line.id === id)
  if (!head || head.owner !== owner) return
  if (head.delivered) queue = queue.filter((line) => line.id !== id)
  else head.owner = undefined
  publish()
}

/** The line reached the live region. It stays claimed until finished. */
export function markExpiredNoticeDelivered(owner: symbol, id: number) {
  const head = queue.find((line) => line.id === id)
  if (!head || head.owner !== owner || head.delivered) return
  head.delivered = true
  publish()
}

/** The delivered line held long enough; the next line may speak. */
export function finishExpiredNoticeLine(owner: symbol, id: number) {
  const head = queue.find((line) => line.id === id)
  if (!head || head.owner !== owner || !head.delivered) return
  queue = queue.filter((line) => line.id !== id)
  publish()
}
