// What a screen reader hears while a tool approval or consent card waits
// (`ApprovalCard.tsx`): the ask with its exact choices, the highlighted
// row as arrows move, the decline note opening, the choice being sent,
// and the exact visible failure. The well itself (a command, a diff, a
// plan, a note preview, raw request text) stays browsable in the card and
// never enters this model, so a long command or plan is not read out
// unasked. A file path and grant targets do speak: they name the object
// being approved, exactly as shown. The decline note text never speaks.
//
// Lines queue in this shared store, keyed by the approval id, not in a
// card. The same thread can show in two panes, and local state would
// speak in both or repeat on return. One mounted card claims each line,
// a claimant leaving before delivery hands it to a remaining card, and a
// delivered line holds for a beat before the next line can clear it, so a
// fast failure cannot cut the sending line off. Sending supersedes an
// undelivered ask: the person has already answered it. Closing the
// decline note or cancelling the turn silences an undelivered prompt, so
// it cannot speak after the state it named has gone. A cancel holds the
// silence until it settles: landed, nothing more speaks; failed, the card
// re-offers its current phase (the ask, the note prompt, or the failure
// once) for the retry. The failure line is
// the card's own exact words, the one spoken failure source: no toast
// repeats it.
import type { CardModel } from './model.ts'

const rowWords = (card: CardModel, index: number): string => {
  const row = card.rows[index]
  if (!row) return ''
  const label = row.label.map(part => part.text).join('')
  return row.description ? `${label}. ${row.description}` : label
}

function wellWords(card: CardModel): string {
  const well = card.well
  if (!well) return ''
  switch (well.kind) {
    case 'command': return 'The command is in the card above the choices.'
    case 'diff': return `File: ${well.diff.path}. ${well.diff.added} added, ${well.diff.removed} removed. The change is in the card above the choices.`
    case 'file': return `File: ${well.path}.`
    case 'plan': return 'The plan is in the card above the choices.'
    case 'notes': return well.consent.preview ? 'The change is in the card above the choices.' : ''
    case 'grants': return well.lines.map(line => line.target ? `${line.name}: ${line.target}.` : `${line.name}.`).join(' ')
    case 'text': return 'The request is in the card above the choices.'
  }
}

/** The ask, word for word where the card has words: title, meta, chip, choices in row order. */
const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`)

export function approvalAskSpoken(card: CardModel, count: number, answerable: boolean, chipLabel?: string): string {
  const chip = chipLabel ?? card.chip?.label
  const parts = [
    count > 1 ? `1 of ${count}.` : '',
    sentence(card.title),
    card.meta ? sentence(card.meta) : '',
    chip && chip !== card.agent ? `${chip}.` : '',
    wellWords(card),
    answerable ? '' : 'You can answer in a moment.',
    `Choices: ${card.rows.map((_, i) => `${i + 1}. ${rowWords(card, i)}`).join(' ')}`,
    'Press a number, or use the arrow keys and Return. Escape cancels the turn.',
  ]
  return parts.filter(Boolean).join(' ')
}

/** What identifies one ask, so an updated card speaks again and a returning pane does not repeat it. */
export function approvalAskKey(card: CardModel, count: number, answerable: boolean, chipLabel?: string): string {
  return JSON.stringify([count, answerable, card.title, card.meta ?? '', chipLabel ?? card.chip?.label ?? '', wellWords(card), card.rows.map((_, i) => rowWords(card, i))])
}

export const approvalHighlightSpoken = (card: CardModel, index: number): string => `${index + 1}. ${rowWords(card, index)}`

export const approvalBusySpoken = (card: CardModel, index: number): string => `Sending your choice: ${rowWords(card, index).replace(/\.$/, '')}.`

type LineKind = 'ask' | 'note' | 'highlight' | 'expanded' | 'busy' | 'error'

interface ApprovalLine {
  id: number
  text: string
  kind: LineKind
  owner: string | null
  delivered: boolean
}

interface ApprovalEntry {
  askKey: string
  /** The current ask reached a screen reader, so the answer floor lifting needs only its short ready line. */
  askDelivered: boolean
  /** A cancel is in flight or landed: no line offers until a failed cancel releases the silence. */
  silenced: boolean
  /** The send or cancel landed and the approval is leaving: no new line offers, and bounded idle cleanup may take it. */
  terminal: boolean
  noteOpen: boolean
  highlight: number | null
  expanded: boolean | null
  busyRow: number | null
  error: string
  errorDelivered: boolean
  queue: ApprovalLine[]
  nextLine: number
}

/** Abandoned cards cannot grow the store without bound. */
const MAX_IDLE_ENTRIES = 32
/** A filled line stays long enough to be announced before the next clears it. */
export const APPROVAL_HOLD_MS = 600

let entries: ReadonlyMap<string, ApprovalEntry> = new Map()
const mounts = new Map<string, number>()
const listeners = new Set<() => void>()
const holdTimers = new Map<string, ReturnType<typeof setTimeout>>()
const notify = () => { for (const listener of listeners) listener() }

export const approvalSpokenEntries = (): ReadonlyMap<string, ApprovalEntry> => entries
export function subscribeApprovalSpoken(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

const idleEntry = (entry: ApprovalEntry): boolean =>
  entry.queue.length === 0 && (entry.busyRow === null || entry.terminal) && (!entry.silenced || entry.terminal)

function pruneIdleEntries(next: Map<string, ApprovalEntry>): Map<string, ApprovalEntry> {
  // Bounded idle cleanup only: a mounted card, an undelivered or holding
  // line, a send in flight, and a cancel in flight keep their claim however
  // many idle approvals cycle past.
  let idle = [...next].filter(([id, value]) => !mounts.has(id) && idleEntry(value))
  while (idle.length > MAX_IDLE_ENTRIES) {
    const [oldest] = idle[0]
    idle = idle.slice(1)
    const timer = holdTimers.get(oldest)
    if (timer) clearTimeout(timer)
    holdTimers.delete(oldest)
    next.delete(oldest)
  }
  return next
}

function setEntry(id: string, entry: ApprovalEntry): void {
  const next = new Map(entries)
  next.delete(id)
  next.set(id, entry)
  entries = pruneIdleEntries(next)
  notify()
}

/** Hold a mounted card's spoken claim, so bounded idle cleanup cannot evict it and repeat its ask. */
export function retainApprovalSpoken(id: string): () => void {
  mounts.set(id, (mounts.get(id) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const count = mounts.get(id) ?? 0
    if (count > 1) mounts.set(id, count - 1)
    else mounts.delete(id)
    const next = pruneIdleEntries(new Map(entries))
    if (next.size !== entries.size) {
      entries = next
      notify()
    }
  }
}

const emptyEntry = (): ApprovalEntry => ({ askKey: '', askDelivered: false, silenced: false, terminal: false, noteOpen: false, highlight: null, expanded: null, busyRow: null, error: '', errorDelivered: false, queue: [], nextLine: 1 })

function push(entry: ApprovalEntry, kind: LineKind, text: string, supersede: LineKind[] = []): ApprovalEntry {
  const queue = entry.queue.filter(line => line.delivered || !supersede.includes(line.kind))
  queue.push({ id: entry.nextLine, text, kind, owner: null, delivered: false })
  return { ...entry, queue, nextLine: entry.nextLine + 1 }
}

/**
 * Offer the ask once per card shape. `force` re-offers it, as when the decline note closes back to the choices.
 * `floor` names the same card while its answer floor held: when that ask already delivered, lifting the floor
 * speaks only `floor.ready`, and when it never delivered the full ask replaces it, choices included, instead
 * of a ready line for a question nobody heard.
 */
export function offerApprovalAsk(id: string, key: string, text: string, force = false, floor?: { key: string; ready: string }): void {
  const entry = entries.get(id) ?? emptyEntry()
  if (entry.silenced || entry.terminal || (!force && entry.askKey === key)) return
  const readyOnly = !force && floor !== undefined && entry.askKey === floor.key && entry.askDelivered
  setEntry(id, push({ ...entry, askKey: key, askDelivered: readyOnly }, 'ask', readyOnly ? floor.ready : text, ['ask', 'note', 'highlight', 'expanded']))
}

/**
 * The decline note opened or closed. Opening supersedes an undelivered
 * ask, since the choices are no longer the current state. True only on
 * the close transition, so the caller re-offers the ask once.
 */
export function offerApprovalNote(id: string, open: boolean, text: string): boolean {
  const entry = entries.get(id) ?? emptyEntry()
  if (entry.silenced || entry.terminal || entry.noteOpen === open) return false
  if (open) setEntry(id, push({ ...entry, noteOpen: true }, 'note', text, ['ask', 'highlight', 'expanded']))
  // Closing silences an undelivered prompt: the choices are current again, and the caller re-offers the ask.
  else setEntry(id, { ...entry, noteOpen: false, queue: entry.queue.filter(line => line.delivered || line.kind !== 'note') })
  return !open
}

/** The highlighted row moved. The first sighting is the ask's own state and stays silent. */
export function offerApprovalHighlight(id: string, index: number, text: string): void {
  const entry = entries.get(id) ?? emptyEntry()
  if (entry.silenced || entry.terminal) { syncApprovalHighlight(id, index); return }
  if (entry.highlight === index) return
  if (entry.highlight === null) { setEntry(id, { ...entry, highlight: index }); return }
  setEntry(id, push({ ...entry, highlight: index }, 'highlight', text, ['highlight']))
}

/** Track the highlight without speaking it, while sending or the decline note owns the line. An error phase still speaks moves: the rows stay answerable. */
export function syncApprovalHighlight(id: string, index: number): void {
  const entry = entries.get(id) ?? emptyEntry()
  if (entry.highlight !== index) setEntry(id, { ...entry, highlight: index })
}

/** Track the well without speaking it, on a card's first mount: a remount offers no stale toggle line. */
export function syncApprovalExpanded(id: string, expanded: boolean): void {
  const entry = entries.get(id) ?? emptyEntry()
  if (entry.expanded !== expanded) setEntry(id, { ...entry, expanded })
}

/** The clamped well opened or closed, in any phase: the toggle works while sending, after a failure, and with the note open. The first sighting stays silent, as with the highlight. A plan keeps its own words, as its link does. */
export function offerApprovalExpanded(id: string, expanded: boolean, plan = false): void {
  const entry = entries.get(id) ?? emptyEntry()
  if (entry.silenced || entry.terminal) { syncApprovalExpanded(id, expanded); return }
  if (entry.expanded === expanded) return
  if (entry.expanded === null) { setEntry(id, { ...entry, expanded }); return }
  setEntry(id, push({ ...entry, expanded }, 'expanded', expanded ? (plan ? 'Showing the full plan.' : 'Showing all lines.') : 'Showing less.', ['expanded']))
}

/** A choice is being sent. Supersedes every undelivered line except a delivered one still holding. */
export function offerApprovalBusy(id: string, row: number, text: string): void {
  const entry = entries.get(id) ?? emptyEntry()
  if (entry.silenced || entry.terminal || entry.busyRow === row) return
  setEntry(id, push({ ...entry, busyRow: row, terminal: false, error: '', errorDelivered: false, noteOpen: false }, 'busy', text, ['ask', 'note', 'highlight', 'expanded', 'busy', 'error']))
}

/**
 * The exact visible failure, the one spoken failure source. It queues behind the sending line, delivered or
 * not, and supersedes highlight or expanded feedback queued while sending, so neither delays the failure.
 * The next press may retry, so the busy row is released.
 */
export function offerApprovalError(id: string, text: string): void {
  const entry = entries.get(id) ?? emptyEntry()
  if (entry.silenced || entry.terminal || (entry.error === text && entry.busyRow === null)) return
  setEntry(id, push({ ...entry, busyRow: null, terminal: false, error: text, errorDelivered: false }, 'error', text, ['highlight', 'expanded']))
}

/**
 * The turn is being cancelled from the card: every undelivered line is stale, prompt included, and
 * nothing offers while the interrupt runs. A delivered line keeps its hold so it cannot repeat.
 * The offer markers reset, so a failed cancel re-offers the card's current phase; a failure that
 * already delivered keeps its marker, so it never speaks twice. A landed cancel never releases
 * the silence, so nothing speaks after it.
 */
export function silenceApprovalSpoken(id: string): void {
  const entry = entries.get(id) ?? emptyEntry()
  setEntry(id, {
    ...entry, silenced: true, terminal: false, askKey: '', askDelivered: false, noteOpen: false, busyRow: null,
    error: entry.errorDelivered ? entry.error : '',
    queue: entry.queue.filter(line => line.delivered),
  })
}

/**
 * The cancel failed and the card stays: release the silence, and the card's next render re-offers
 * its current phase once, the ask while idle, the prompt with the note open, or the failure.
 */
export function releaseApprovalSilence(id: string): void {
  const entry = entries.get(id)
  if (entry?.silenced) setEntry(id, { ...entry, silenced: false, terminal: false })
}

/**
 * The send or cancel landed and the approval is leaving. Undelivered lines
 * clear, so a sole pane returning after a landed decline send hears no stale
 * sending line; a delivered line keeps its hold. The phase claim stays
 * locked, no new line offers, and bounded idle cleanup may take the entry
 * once its queue has drained.
 */
export function settleApprovalSpoken(id: string): void {
  const entry = entries.get(id) ?? emptyEntry()
  if (!entry.terminal) setEntry(id, { ...entry, terminal: true, noteOpen: false, queue: entry.queue.filter(line => line.delivered) })
}

export type ApprovalSpokenClaim = 'pending' | 'delivered' | 'other' | 'none'

/** The line at the head of the queue, for the hook's label key. */
export function approvalHead(id: string): { id: number; text: string } | null {
  const head = entries.get(id)?.queue[0]
  return head ? { id: head.id, text: head.text } : null
}

/** Claim the head line for a mounted card. Idempotent for the owner. A delivered line whose owner left transfers to a remaining card for the rest of its hold, so exactly one live region stays filled. */
export function claimApprovalSpoken(id: string, instance: string): ApprovalSpokenClaim {
  const entry = entries.get(id)
  const head = entry?.queue[0]
  if (!entry || !head) return 'none'
  if (head.owner === instance) return head.delivered ? 'delivered' : 'pending'
  if (head.owner) return 'other'
  setEntry(id, { ...entry, queue: [{ ...head, owner: instance }, ...entry.queue.slice(1)] })
  return head.delivered ? 'delivered' : 'pending'
}

/** Mark the head line delivered and hold it before the next line clears it. */
export function deliverApprovalSpoken(id: string, lineId: number, instance: string): boolean {
  const entry = entries.get(id)
  const head = entry?.queue[0]
  if (!entry || !head || head.id !== lineId || head.owner !== instance || head.delivered) return false
  setEntry(id, { ...entry, askDelivered: entry.askDelivered || head.kind === 'ask', errorDelivered: entry.errorDelivered || head.kind === 'error', queue: [{ ...head, delivered: true }, ...entry.queue.slice(1)] })
  const timer = setTimeout(() => {
    holdTimers.delete(id)
    const current = entries.get(id)
    if (current?.queue[0]?.id === lineId && current.queue[0].delivered) {
      setEntry(id, { ...current, queue: current.queue.slice(1) })
    }
  }, APPROVAL_HOLD_MS)
  holdTimers.set(id, timer)
  return true
}

/** The claiming card left: a remaining card may take the line, delivered or not, for the rest of its hold. */
export function releaseApprovalSpoken(id: string, instance: string): void {
  const entry = entries.get(id)
  const head = entry?.queue[0]
  if (entry && head && head.owner === instance) {
    setEntry(id, { ...entry, queue: [{ ...head, owner: null }, ...entry.queue.slice(1)] })
  }
}

export function resetApprovalSpoken(): void {
  for (const timer of holdTimers.values()) clearTimeout(timer)
  holdTimers.clear()
  mounts.clear()
  entries = new Map()
  notify()
}
