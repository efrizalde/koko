// Proactive panels (#262): which panel a live thread event offers, and the record of offers already made.
//
// An offer has a key that names what it is about: the changes of one turn, one pull request, one subagent. Each key is offered
// once per thread. Closing a proactive tab is therefore remembered without watching the close: the same key never opens it
// again, and only something genuinely new (another turn that changed files, another pull request, another subagent) does.
// Manual opens never consult this record. Pure and dependency-free, so `bun test` covers it without the app.
import type { ThreadEvent } from '../../../../packages/koko-client/src/types.ts'

export type ProactiveOffer =
  /** The turn changed files: its diff. */
  | { kind: 'diff'; key: string }
  /** The turn created or pushed to this pull request. */
  | { kind: 'pr'; key: string; url: string }
  /** A subagent started: the Agents panel. */
  | { kind: 'agents'; key: string }

/** The offer `event` makes, or null. Events from before `since` (the moment the setting was turned on) offer nothing, so
 *  turning the setting on affects only what happens afterwards. */
export function offerFor(event: ThreadEvent, since: number): ProactiveOffer | null {
  const at = Date.parse(event.at)
  if (!Number.isFinite(at) || at < since) return null
  switch (event.kind) {
    case 'checkpoint_updated': {
      const { checkpoint } = event
      if (!checkpoint.after || checkpoint.after === checkpoint.before) return null
      return { kind: 'diff', key: `diff:${checkpoint.turn_id}` }
    }
    case 'pull_request_linked': {
      const { link } = event
      return { kind: 'pr', key: `pr:${link.owner}/${link.repo}#${link.number}`.toLowerCase(), url: link.url }
    }
    case 'runtime_task_started':
      return event.task.kind === 'agent' ? { kind: 'agents', key: `agents:${event.task.id}` } : null
    default:
      return null
  }
}

/** Keys kept per thread, and threads kept: enough to outlast any revisit, small enough to persist with the layout. */
export const KEYS_PER_THREAD = 64
export const THREADS_KEPT = 200

export type OfferRecordsJson = [string, string[]][]

/** Offers already made, per thread, oldest thread first. */
export class OfferRecords {
  private readonly threads = new Map<string, string[]>()

  static restore(value: unknown): OfferRecords {
    const records = new OfferRecords()
    if (!Array.isArray(value)) return records
    for (const entry of value.slice(-THREADS_KEPT)) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) continue
      const keys = entry[1].filter((key: unknown): key is string => typeof key === 'string').slice(-KEYS_PER_THREAD)
      if (keys.length) records.threads.set(entry[0], keys)
    }
    return records
  }

  /** Whether `key` is new for `threadId`; a new key is recorded, so a second claim of it is refused. */
  claim(threadId: string, key: string): boolean {
    const keys = this.threads.get(threadId) ?? []
    if (keys.includes(key)) return false
    this.threads.delete(threadId)
    if (this.threads.size >= THREADS_KEPT) this.threads.delete(this.threads.keys().next().value!)
    this.threads.set(threadId, [...keys, key].slice(-KEYS_PER_THREAD))
    return true
  }

  /** Forget a thread (archived). */
  forget(threadId: string) {
    this.threads.delete(threadId)
  }

  toJSON(): OfferRecordsJson {
    return [...this.threads]
  }
}

/** The stored setting: off, or on since a moment (epoch milliseconds). Anything else reads as off. */
export function normalizeProactiveSetting(value: unknown): { enabled: false } | { enabled: true; since: number } {
  if (value && typeof value === 'object' && (value as { enabled?: unknown }).enabled === true) {
    const since = (value as { since?: unknown }).since
    if (typeof since === 'number' && Number.isFinite(since)) return { enabled: true, since }
  }
  return { enabled: false }
}
