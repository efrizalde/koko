// What a screen reader hears from the running turn's checklist strip
// (`PlanStrip.tsx`). The strip line swaps as the step changes, but nothing
// announced it, so progress was silent unless the reader kept returning to
// the toggle. The current step and the done count now speak through one
// polite live region that mounts empty and fills after a beat, since a
// region mounting with its text can be missed.
//
// Claims live in this shared store, keyed by machine, thread, and turn, not
// in the strip. The same thread can show in two panes, and local state would
// speak in both or again on return. One mounted strip claims each line, the
// others stay quiet, and a delivered line never repeats for that turn. A
// claimant leaving before delivery hands the line to a remaining strip, and
// a step that changes while the strip is hidden behind a request card speaks
// on return. Rapid steps coalesce: a line still waiting to fill is replaced
// by the newest one, and a filled line holds briefly before the next step
// can clear it, so neither announcement is cut off.
import { planProgress, planStepLabel, type PlanStep } from '../../../../packages/koko-client/src/plan.ts'

/** The strip's all-done line, shared by the visible label and the spoken line. */
export function planAllDoneLine(total: number): string {
  return total === 1 ? 'All 1 task done' : `All ${total} tasks done`
}

/** The strip's own words: the done count, then the step in hand or next. */
export function planStripLine(steps: readonly PlanStep[]): string {
  const { done, total, current } = planProgress(steps)
  if (!current) return `${planAllDoneLine(total)}.`
  return `Tasks, ${done} of ${total} done. ${current.status === 'running' ? 'Now' : 'Next'}: ${planStepLabel(current)}.`
}

export function planStripKey(threadId: string, turnId: string, machineId?: string): string {
  return JSON.stringify([machineId ?? '', threadId, turnId])
}

interface PlanStripEntry {
  line: string
  owner: string | null
  delivered: boolean
  holdUntil: number
}

/** How long a filled line stays before the next step can clear it. */
export const PLAN_STRIP_HOLD_MS = 600
/** Delivered turns kept so returning stays silent, oldest dropped first. */
const MAX_ENTRIES = 64

let entries: ReadonlyMap<string, PlanStripEntry> = new Map()
const holdTimers = new Map<string, ReturnType<typeof setTimeout>>()
const listeners = new Set<() => void>()
const notify = () => { for (const listener of listeners) listener() }

export const planStripEntries = (): ReadonlyMap<string, PlanStripEntry> => entries
export function subscribePlanStrip(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function setEntry(key: string, entry: PlanStripEntry): void {
  const next = new Map(entries)
  next.delete(key)
  next.set(key, entry)
  if (next.size > MAX_ENTRIES) {
    for (const [oldKey, old] of next) {
      if (next.size <= MAX_ENTRIES) break
      if (oldKey !== key && old.delivered) next.delete(oldKey)
    }
  }
  entries = next
  notify()
}

export type PlanStripClaim = 'pending' | 'delivered' | 'other' | 'held'

export interface PlanStripLabel { key: string; line: string }

/** The label a mounted strip may still show. Switching the strip to another
 * turn consumes the delivered label, so switching back cannot speak it
 * again through the stale local state. */
export function planStripLabelFor(label: PlanStripLabel | null, key: string): PlanStripLabel | null {
  return label?.key === key ? label : null
}

/** Claim the current line for one mounted strip. Idempotent for the owner. */
export function claimPlanStrip(key: string, line: string, instance: string, now = Date.now()): PlanStripClaim {
  const entry = entries.get(key)
  if (!entry) {
    setEntry(key, { line, owner: instance, delivered: false, holdUntil: 0 })
    return 'pending'
  }
  if (entry.line === line) {
    if (entry.owner === instance) return entry.delivered ? 'delivered' : 'pending'
    if (!entry.owner && !entry.delivered) {
      setEntry(key, { ...entry, owner: instance })
      return 'pending'
    }
    return 'other'
  }
  // A newer step while the filled line still holds: the strip keeps its
  // latest line and claims again when the hold ends, so steps that arrive
  // during the hold coalesce into the newest one.
  if (entry.delivered && entry.holdUntil > now) return 'held'
  if (!entry.delivered) {
    // Still waiting to fill: the newest step replaces the stale one and
    // stays with the current owner, so a second pane cannot steal it.
    const owner = entry.owner ?? instance
    setEntry(key, { line, owner, delivered: false, holdUntil: 0 })
    return owner === instance ? 'pending' : 'other'
  }
  setEntry(key, { line, owner: instance, delivered: false, holdUntil: 0 })
  return 'pending'
}

/** Mark the line delivered and hold it. Only the owner, with the current
 * words, can. */
export function deliverPlanStrip(key: string, line: string, instance: string, now = Date.now()): boolean {
  const entry = entries.get(key)
  if (!entry || entry.owner !== instance || entry.line !== line || entry.delivered) return false
  const holdUntil = now + PLAN_STRIP_HOLD_MS
  setEntry(key, { ...entry, delivered: true, holdUntil })
  const old = holdTimers.get(key)
  if (old) clearTimeout(old)
  const timer = setTimeout(() => {
    holdTimers.delete(key)
    const current = entries.get(key)
    if (current?.delivered && current.holdUntil === holdUntil) setEntry(key, { ...current, holdUntil: 0 })
  }, PLAN_STRIP_HOLD_MS)
  holdTimers.set(key, timer)
  return true
}

/** A strip leaving before delivery hands the line to a remaining strip. */
export function releasePlanStrip(key: string, instance: string): void {
  const entry = entries.get(key)
  if (!entry || entry.owner !== instance || entry.delivered) return
  setEntry(key, { ...entry, owner: null })
}

/** Tests only: start from no claims. */
export function resetPlanStripSpoken(): void {
  for (const timer of holdTimers.values()) clearTimeout(timer)
  holdTimers.clear()
  entries = new Map()
  notify()
}
