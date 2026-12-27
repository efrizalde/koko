// Spoken lines and the shared press claim for the transcript sign-in chip
// (`SignInChip.tsx`). The chip label changes in place while disabled, so it
// cannot carry the result itself: one announcer per mounted chip claims each
// queued line for its machine, thread, and tool call, so the same row in two
// panes speaks once. An owner that leaves before delivery releases the line
// for the remaining or returning pane; a delivered line is finished, never
// repeated. Failure stays with its problem toast, the single spoken source.
// A thread that moves machines remounts its chip under the new machine: the
// claim and its queued lines follow when no chip is left mounted under the
// old machine, including a new chip that mounted beside the old one and
// inherits only when the old one leaves, so it still shows busy or done and
// cannot queue the sign-in twice. Identical ids mounted on both machines at
// once are separate rows and never steal each other's claim.
export type SignInChipPhase = 'idle' | 'busy' | 'done'
export type SignInChipLine = { id: number; text: string }

type Identity = { machineId?: string; threadId: string; callId: string }
type Entry = { phase: Exclude<SignInChipPhase, 'idle'>; attempt: number; key: string; threadId: string; callId: string }
type QueuedLine = SignInChipLine & { key: string; attempt: number; kind: 'busy' | 'done'; owner?: symbol; delivered?: boolean }

const entries = new Map<string, Entry>()
const mounted = new Map<string, Set<symbol>>()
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

/** Follow a claim across a thread move. Only an entry whose machine has no
 * chip left mounted may move, and only into an identity with no claim of
 * its own, so a separate identical row still mounted on the other machine
 * keeps its state. Queued undelivered lines move with it; a line already
 * delivered under the old machine is finished and leaves the queue. */
function migrateSignInChip(identity: Identity) {
  const key = keyOf(identity)
  if (entries.has(key)) return
  let candidate: Entry | undefined
  for (const entry of entries.values()) {
    if (entry.threadId !== identity.threadId || entry.callId !== identity.callId) continue
    if (mounted.get(entry.key)?.size) continue
    if (!candidate || entry.attempt > candidate.attempt) candidate = entry
  }
  if (!candidate) return
  const from = candidate.key
  entries.delete(from)
  queue = queue.filter((line) => !(line.key === from && line.delivered))
  for (const line of queue) {
    if (line.key !== from) continue
    line.key = key
    line.owner = undefined
  }
  candidate.key = key
  entries.set(key, candidate)
  publish()
}

/** Register a mounted chip. Mounting under a new machine after a move
 * migrates the claim before the chip can be pressed or claim its line.
 * Returns the unmount cleanup. */
export function mountSignInChip(owner: symbol, identity: Identity): () => void {
  migrateSignInChip(identity)
  const key = keyOf(identity)
  const owners = mounted.get(key) ?? new Set<symbol>()
  owners.add(owner)
  mounted.set(key, owners)
  return () => {
    owners.delete(owner)
    if (!owners.size) mounted.delete(key)
    // Wake a chip already mounted under the new machine so its claim effect
    // can inherit now that no chip remains under the old one.
    publish()
  }
}

/** The entry for a settle, by identity or by its unique attempt when the
 * claim migrated to the thread's new machine while the request ran. */
function entryFor(identity: Identity, attempt: number): Entry | undefined {
  const entry = entries.get(keyOf(identity))
  if (entry?.attempt === attempt) return entry
  for (const other of entries.values()) if (other.attempt === attempt) return other
  return undefined
}

/** Claim the press synchronously, so same-tick presses and two panes cannot
 * queue the sign-in request twice. The busy line pins the names at press. */
export function beginSignInChip(identity: Identity, agent: string, service: string): number | null {
  migrateSignInChip(identity)
  const key = keyOf(identity)
  if (entries.has(key)) return null
  const attempt = nextAttempt++
  entries.set(key, { phase: 'busy', attempt, key, threadId: identity.threadId, callId: identity.callId })
  queue = [...queue, { id: nextLine++, key, attempt, kind: 'busy', text: `Asking ${agent} to sign in to ${service}.` }]
  publish()
  return attempt
}

/** The request queued. The done line waits for a mounted chip if every pane
 * left while it ran, then speaks once on return. */
export function succeedSignInChip(identity: Identity, attempt: number, agent: string, service: string): boolean {
  const entry = entryFor(identity, attempt)
  if (!entry || entry.phase !== 'busy') return false
  entry.phase = 'done'
  queue = [...queue, { id: nextLine++, key: entry.key, attempt, kind: 'done', text: `Asked ${agent} to sign in to ${service}.` }]
  publish()
  return true
}

/** The request failed and its toast speaks. Drop this attempt's busy line,
 * delivered or not, so a stale asking line never lands after the failure and
 * a repeat press can speak the same busy words again. */
export function failSignInChip(identity: Identity, attempt: number): boolean {
  const entry = entryFor(identity, attempt)
  if (!entry || entry.phase !== 'busy') return false
  entries.delete(entry.key)
  queue = queue.filter((line) => !(line.key === entry.key && line.attempt === attempt && line.kind === 'busy'))
  publish()
  return true
}

/** The head line for this chip, claimed on first read. Migration is
 * rechecked here so a chip mounted beside the old machine inherits the
 * claim and queued line once the old chip leaves, with no press needed. */
export function claimSignInChipLine(owner: symbol, identity: Identity): SignInChipLine | null {
  migrateSignInChip(identity)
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
