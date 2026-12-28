// Spoken results for the schedule proposal card. The card arrived in silence, a failed
// decision left only a plain error line, and the same proposal in two panes could be
// decided twice. One shared store per proposal claims each line for exactly one
// mounted announcer and claims the decision itself across revisions, so a revision
// arriving mid-decision cannot unlock the card or strand the failure line. The second
// pane mirrors the busy label instead of sending the same change again. The prompt
// never speaks. Busy keeps one card status row live, handing that ownership to a
// remaining pane when the pressing pane leaves.

import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'

export const SCHEDULE_SPOKEN_HOLD_MS = 600
const FILL_MS = 50
const MAX_SLOTS = 32
const MAX_QUEUE = 8

type Entry = { id: number; line: string; ask: boolean; owner: string | null; delivered: boolean }
type Slot = { queue: Entry[]; busy: string | null; busyToken: number; busyOwner: string | null; panes: Set<string>; askId: string; askLine: string }

const slots = new Map<string, Slot>()
const listeners = new Set<() => void>()
let version = 0
let nextId = 1

function notify() {
  version++
  for (const listener of listeners) listener()
}

function slot(key: string): Slot {
  let found = slots.get(key)
  if (!found) {
    if (slots.size >= MAX_SLOTS) {
      for (const [old, value] of slots) {
        if (!value.busy && !value.queue.length && !value.panes.size) { slots.delete(old); break }
      }
    }
    found = { queue: [], busy: null, busyToken: 0, busyOwner: null, panes: new Set(), askId: '', askLine: '' }
    slots.set(key, found)
  }
  return found
}

function dropAsk(value: Slot) {
  value.queue = value.queue.filter(entry => !entry.ask || entry.delivered)
}

/** The proposal line, offered once per revision. Updated words supersede an undelivered line. */
export function offerScheduleAsk(key: string, askId: string, line: string) {
  const value = slot(key)
  // A revision arriving mid-decision waits. The card offers it again once busy clears,
  // so the failure line is never queued behind a proposal nobody can answer yet.
  if (value.busy) return
  if (value.askId === askId && value.askLine === line) return
  value.askId = askId
  value.askLine = line
  dropAsk(value)
  value.queue = [...value.queue.slice(-(MAX_QUEUE - 1)), { id: nextId++, line, ask: true, owner: null, delivered: false }]
  notify()
}

/** A failed decision speaks its exact visible line. Each attempt is a fresh line. */
export function offerScheduleFailure(key: string, line: string) {
  const value = slot(key)
  dropAsk(value)
  value.queue = [...value.queue.slice(-(MAX_QUEUE - 1)), { id: nextId++, line, ask: false, owner: null, delivered: false }]
  notify()
}

/** Claim the decision for the whole proposal, across revisions. The token identifies
 *  this press at release, so a stale finally cannot clear a newer decision. Zero means
 *  another pane is already deciding. */
export function beginScheduleDecision(key: string, busy: string, owner: string): number {
  const value = slot(key)
  if (value.busy) return 0
  value.busy = busy
  value.busyToken = nextId++
  value.busyOwner = owner
  dropAsk(value)
  notify()
  return value.busyToken
}

export function endScheduleDecision(key: string, token: number) {
  const value = slots.get(key)
  if (!value?.busy || value.busyToken !== token) return
  value.busy = null
  value.busyToken = 0
  value.busyOwner = null
  notify()
}

/** Track mounted panes so exactly one busy row stays live. The pressing pane owns it
 *  first; when it leaves, the next mounted pane takes the live row over. */
export function registerSchedulePane(key: string, owner: string) {
  const value = slot(key)
  if (value.panes.has(owner)) return
  value.panes.add(owner)
  if (value.busy && (!value.busyOwner || !value.panes.has(value.busyOwner))) value.busyOwner = owner
  notify()
}

export function unregisterSchedulePane(key: string, owner: string) {
  const value = slots.get(key)
  if (!value?.panes.delete(owner)) return
  if (value.busyOwner === owner) value.busyOwner = value.panes.values().next().value ?? null
  notify()
}

export function scheduleBusyOwner(key: string): string | null {
  return slots.get(key)?.busyOwner ?? null
}

export function scheduleBusy(key: string): string {
  return slots.get(key)?.busy ?? ''
}

export function claimScheduleLine(key: string, owner: string): Entry | null {
  const head = slots.get(key)?.queue[0]
  if (!head || head.delivered) return null
  if (head.owner && head.owner !== owner) return null
  head.owner = owner
  return head
}

export function releaseScheduleLine(key: string, owner: string) {
  const head = slots.get(key)?.queue[0]
  if (head && !head.delivered && head.owner === owner) { head.owner = null; notify() }
}

/** Mark the head delivered. It holds the queue briefly so the next line cannot clear it
 *  before a reader takes it, then leaves even if its owner has gone. */
export function deliverScheduleLine(key: string, id: number) {
  const value = slots.get(key)
  const head = value?.queue[0]
  if (!value || !head || head.id !== id || head.delivered) return
  head.delivered = true
  notify()
  setTimeout(() => {
    value.queue = value.queue.filter(entry => entry.id !== id)
    notify()
  }, SCHEDULE_SPOKEN_HOLD_MS)
}

export function scheduleHeadId(key: string): number {
  return slots.get(key)?.queue[0]?.id ?? 0
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** The label one announcer shows. Fills after a beat so the live region transitions,
 *  clears when its line leaves, and hands an undelivered line over on hide or unmount. */
export function useScheduleSpoken(key: string, visible: boolean, paneOwner?: string): string {
  const ownId = useId()
  const owner = paneOwner ?? ownId
  const [label, setLabel] = useState<{ id: number; line: string; until: number } | null>(null)
  const labelRef = useRef(label)
  labelRef.current = label
  const seen = useSyncExternalStore(subscribe, () => version, () => version)
  const headId = scheduleHeadId(key)
  useEffect(() => {
    if (!visible) {
      releaseScheduleLine(key, owner)
      return
    }
    const held = labelRef.current
    if (held && held.id !== headId && Date.now() < held.until) {
      const timer = setTimeout(() => setLabel(null), held.until - Date.now())
      return () => clearTimeout(timer)
    }
    const head = claimScheduleLine(key, owner)
    if (!head) {
      // Another pane owns the line, or ours was delivered and is holding. A label for a
      // line that has left the queue clears so the next fill transitions.
      if (labelRef.current && labelRef.current.id !== headId) setLabel(null)
      return
    }
    if (labelRef.current?.id === head.id) return
    setLabel(null)
    const timer = setTimeout(() => {
      deliverScheduleLine(key, head.id)
      setLabel({ id: head.id, line: head.line, until: Date.now() + SCHEDULE_SPOKEN_HOLD_MS })
    }, FILL_MS)
    return () => { clearTimeout(timer); releaseScheduleLine(key, owner) }
  }, [key, visible, owner, headId, seen])
  useEffect(() => () => releaseScheduleLine(key, owner), [key, owner])
  return label && (label.id === headId || Date.now() < label.until) ? label.line : ''
}

export function useScheduleBusy(key: string, owner: string): { busy: string; spoken: boolean } {
  useSyncExternalStore(subscribe, () => version, () => version)
  useEffect(() => {
    registerSchedulePane(key, owner)
    return () => unregisterSchedulePane(key, owner)
  }, [key, owner])
  const busy = scheduleBusy(key)
  return { busy, spoken: !!busy && scheduleBusyOwner(key) === owner }
}
