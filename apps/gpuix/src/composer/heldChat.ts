// A new chat held in this app for a machine that is away, because its attachments are too large for
// the outbox's queued-send limit (`attachmentBudget.ts`). It shows as waiting, with the stay-open
// note, and lives only while the app does: nothing here is stored. When the machine becomes
// reachable each attachment is copied to it under its own asset id (so a retry copies nothing twice)
// and the chat is created there with the thread and message ids it was composed with, which the
// daemon answers idempotently if a reply is lost. A drop mid-copy waits for the next return; a
// missing local attachment, or a create the machine refuses, fails the chat with that reason.
import type { MachineId, ThreadId, ThreadsCreateParams } from '../../../../packages/koko-client/src/types.ts'

/** One attachment of the held message, copied to the target under the same asset id. */
export interface HeldAttachment {
  asset_id: string
  name: string
  media_type: string
  size: number
}

/** A failed hold carries the error itself; the surface words it (`sendFailure`, `toastProblem`). */
export type HeldOutcome = { state: 'created' } | { state: 'failed'; error: unknown }

/** The attachment is no longer on this machine: the hold fails naming the file, never retries. */
export class MissingAttachmentError extends Error {
  readonly attachmentName: string
  constructor(name: string) {
    super(`${name} is no longer on this machine, so the chat could not be sent. Attach it again and retry.`)
    this.name = 'MissingAttachmentError'
    this.attachmentName = name
  }
}

export interface HeldChatDeps {
  /** Whether the machine can take a call right now. */
  reachable(machineId: MachineId): boolean
  /** Told when machines or their status change; returns the unsubscribe. */
  onMachinesChanged(listener: () => void): () => void
  /** Copy one attachment to the machine, under its own asset id. Throws `MissingAttachmentError`
   *  when this machine no longer holds it, an away error when the machine drops. */
  copyAttachment(machineId: MachineId, attachment: HeldAttachment): Promise<void>
  /** Create the chat on the machine, with the ids it was composed with. */
  create(machineId: MachineId, params: ThreadsCreateParams & { thread_id: ThreadId }): Promise<unknown>
}

/** The machine dropped (or never arrived): wait for its next return instead of failing. A lost reply
 *  counts too, because the create's ids make repeating it safe. */
const isAway = (error: unknown): boolean => {
  const name = error && typeof error === 'object' ? (error as { name?: unknown }).name : undefined
  return name === 'OfflineError' || name === 'UnknownMachineError' || name === 'ConnectionClosedError'
}

/** The message's attachments, each distinct one once. */
export function heldAttachments(params: Pick<ThreadsCreateParams, 'message'>): HeldAttachment[] {
  const seen = new Set<string>()
  const attachments: HeldAttachment[] = []
  for (const part of params.message?.parts ?? []) {
    if (part.type !== 'attachment' || seen.has(part.asset_id)) continue
    seen.add(part.asset_id)
    attachments.push({ asset_id: part.asset_id, name: part.name, media_type: part.media_type, size: part.size })
  }
  return attachments
}

interface Held {
  machineId: MachineId
  params: ThreadsCreateParams & { thread_id: ThreadId }
  onOutcome: (outcome: HeldOutcome) => void
  attempting: boolean
}

/**
 * The held chats of this window, keyed by thread id. `hold` registers one (a second hold of the same
 * thread is the same wait) and tries at once when the machine is already back; every machine change
 * retries the ones still waiting. The outcome is reported exactly once, through the same waiting
 * bubble a queued send resolves.
 */
export function createHeldChats(deps: HeldChatDeps) {
  const held = new Map<ThreadId, Held>()
  let unsubscribe: (() => void) | null = null

  const settle = (threadId: ThreadId, entry: Held, outcome: HeldOutcome) => {
    if (held.get(threadId) !== entry) return
    held.delete(threadId)
    if (!held.size && unsubscribe) { unsubscribe(); unsubscribe = null }
    entry.onOutcome(outcome)
  }

  const attempt = async (threadId: ThreadId, entry: Held) => {
    if (entry.attempting || held.get(threadId) !== entry || !deps.reachable(entry.machineId)) return
    entry.attempting = true
    try {
      for (const attachment of heldAttachments(entry.params)) await deps.copyAttachment(entry.machineId, attachment)
      await deps.create(entry.machineId, entry.params)
      settle(threadId, entry, { state: 'created' })
    } catch (error) {
      if (isAway(error)) return // The machine dropped again: the next return retries the whole copy.
      settle(threadId, entry, { state: 'failed', error })
    } finally {
      entry.attempting = false
    }
  }

  const retryAll = () => { for (const [threadId, entry] of [...held]) void attempt(threadId, entry) }

  return {
    hold(machineId: MachineId, params: ThreadsCreateParams & { thread_id: ThreadId }, onOutcome: (outcome: HeldOutcome) => void) {
      if (held.has(params.thread_id)) return
      const entry: Held = { machineId, params, onOutcome, attempting: false }
      held.set(params.thread_id, entry)
      if (!unsubscribe) unsubscribe = deps.onMachinesChanged(retryAll)
      void attempt(params.thread_id, entry)
    },
    /** How many chats are held now (tests, and nothing else reads it). */
    size: () => held.size,
  }
}
export type HeldChats = ReturnType<typeof createHeldChats>
