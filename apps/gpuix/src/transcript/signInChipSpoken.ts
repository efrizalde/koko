// Spoken lines and the shared press claim for the transcript sign-in chip
// (`SignInChip.tsx`). The chip label changes in place while disabled, so it
// cannot carry the result itself: one announcer per mounted chip claims each
// queued line for its machine, thread, and tool call, so the same row in two
// panes speaks once. An owner that leaves before delivery releases the line
// for the remaining or returning pane; a delivered line is finished, never
// repeated. Failure stays with its problem toast, the single spoken source.
export type SignInChipPhase = 'idle' | 'busy' | 'done'
export type SignInChipLine = { id: number; text: string }

type Identity = { machineId?: string; threadId: string; callId: string }
type Entry = { phase: Exclude<SignInChipPhase, 'idle'>; attempt: number }
type QueuedLine = SignInChipLine & { key: string; attempt: number; kind: 'busy' | 'done'; owner?: symbol; delivered?: boolean }

const entries = new Map<string, Entry>()
let queue: QueuedLine[] = []
let nextAttempt = 1
let nextLine = 1
let version = 0
const listeners = new Set<() => void>()

const keyOf = ({ machineId, threadId, callId }: Identity) => JSON.stringify([machineId ?? 'local', threadId, callId])

function publish() {
  version++
  listeners.forEach((listener) => listener())
}

export function subscribeSignInChipSpoken(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function signInChipSpokenVersion(): number {
  return version
}

export function signInChipPhase(identity: Identity): SignInChipPhase {
  return entries.get(keyOf(identity))?.phase ?? 'idle'
}

/** Claim the press synchronously, so same-tick presses and two panes cannot
 * queue the sign-in request twice. The busy line pins the names at press. */
export function beginSignInChip(identity: Identity, agent: string, service: string): number | null {
  const key = keyOf(identity)
  if (entries.has(key)) return null
  const attempt = nextAttempt++
  entries.set(key, { phase: 'busy', attempt })
  queue = [...queue, { id: nextLine++, key, attempt, kind: 'busy', text: `Asking ${agent} to sign in to ${service}.` }]
  publish()
  return attempt
}

/** The request queued. The done line waits for a mounted chip if every pane
 * left while it ran, then speaks once on return. */
export function succeedSignInChip(identity: Identity, attempt: number, agent: string, service: string): boolean {
  const key = keyOf(identity)
  const entry = entries.get(key)
  if (!entry || entry.phase !== 'busy' || entry.attempt !== attempt) return false
  entries.set(key, { phase: 'done', attempt })
  queue = [...queue, { id: nextLine++, key, attempt, kind: 'done', text: `Asked ${agent} to sign in to ${service}.` }]
  publish()
  return true
}

/** The request failed and its toast speaks. Drop this attempt's busy line,
 * delivered or not, so a stale asking line never lands after the failure and
 * a repeat press can speak the same busy words again. */
export function failSignInChip(identity: Identity, attempt: number): boolean {
  const key = keyOf(identity)
  const entry = entries.get(key)
  if (!entry || entry.phase !== 'busy' || entry.attempt !== attempt) return false
  entries.delete(key)
  queue = queue.filter((line) => !(line.key === key && line.attempt === attempt && line.kind === 'busy'))
  publish()
  return true
}

/** The head line for this chip, claimed on first read. */
export function claimSignInChipLine(owner: symbol, identity: Identity): SignInChipLine | null {
  const key = keyOf(identity)
  const head = queue.find((line) => line.key === key)
  if (!head || (head.owner && head.owner !== owner)) return null
  if (!head.owner) {
    head.owner = owner
    publish()
  }
  return head
}

/** The owner left. An undelivered line goes back for another pane; a line
 * already set in the live region is done and leaves the queue. */
export function releaseSignInChipLine(owner: symbol, id: number) {
  const head = queue.find((line) => line.id === id)
  if (!head || head.owner !== owner) return
  if (head.delivered) queue = queue.filter((line) => line.id !== id)
  else head.owner = undefined
  publish()
}

/** The line reached the live region. False when a failure cancelled it
 * during the clear-then-set wait, so the announcer must not set it. */
export function markSignInChipDelivered(owner: symbol, id: number): boolean {
  const head = queue.find((line) => line.id === id)
  if (!head || head.owner !== owner) return false
  if (!head.delivered) {
    head.delivered = true
    publish()
  }
  return true
}

/** The delivered line held long enough; the next line may speak. */
export function finishSignInChipLine(owner: symbol, id: number) {
  const head = queue.find((line) => line.id === id)
  if (!head || head.owner !== owner || !head.delivered) return
  queue = queue.filter((line) => line.id !== id)
  publish()
}
