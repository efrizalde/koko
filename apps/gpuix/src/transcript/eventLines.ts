// Event lines, the wavy rows between turns (`WavyLine.tsx`): how many the transcript shows, what one says on hover, the
// "3 hours later" pause, and jumping to one from the thread menu.
//
// Density is a per-device preference (`platform/prefs.ts`), like the math switch. "Important" keeps the rows that change
// what the next turn runs with (session, model, permissions, branch, fork, rewind, harness, compaction, context refresh) and drops the
// incidental ones (agent updates, background compactions, pauses, system rows). "None" hides every row that is only a
// marker; a context refresh or an account notice holds content or an action, so it always shows.
//
// The jump list follows the pin jump (`pinJump.ts`): the transcript publishes the event rows it built for each pane, the
// thread menu reads them and asks for a jump, and the transcript reveals that row.
import { useSyncExternalStore } from 'react'
import { calendarDateLabel, clockTime } from '@/lib/format'
import { readPref, writePref } from '../platform/prefs.ts'

export type EventDensity = 'all' | 'important' | 'none'
/** `always`: holds content or an action, so it shows at every density. */
export type EventImportance = 'always' | 'important' | 'minor'

export const EVENT_DENSITY_OPTIONS: { value: EventDensity; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'important', label: 'Important' },
  { value: 'none', label: 'None' },
]

export const EVENT_DENSITY_DESCRIPTIONS: Record<EventDensity, string> = {
  all: 'Show every event between turns: model and permission changes, new sessions, rewinds, agent updates, and pauses.',
  important: 'Show the events that change what the next turn runs with. Agent updates, pauses, and background compactions are hidden.',
  none: 'Hide the lines between turns. Context refreshes and account notices still show.',
}

const KEY = 'transcript.eventLines'
const normalize = (value: unknown): EventDensity => (value === 'important' || value === 'none' ? value : 'all')
let density = normalize(readPref<string>(KEY, 'all'))
const densityListeners = new Set<() => void>()

export function useEventDensity(): EventDensity {
  return useSyncExternalStore(
    (listener) => { densityListeners.add(listener); return () => densityListeners.delete(listener) },
    () => density,
  )
}

export function setEventDensity(next: EventDensity) {
  if (next === density) return
  density = next
  writePref(KEY, next)
  for (const listener of densityListeners) listener()
}

/** Whether a row of this importance shows at this density. */
export function eventShown(current: EventDensity, importance: EventImportance): boolean {
  return importance === 'always' || current === 'all' || (current === 'important' && importance === 'important')
}

/** The hover line on an event: "Today at 11:17 PM", with who did it first when known ("You · Today at 11:17 PM"). */
export function eventHint(at: string | null | undefined, who?: string): string | undefined {
  // "Today · Saturday, Dec 19, 2026" reads as just "Today"; other days keep their date.
  const day = at ? calendarDateLabel(at).split(' · ')[0]! : ''
  const time = at ? clockTime(at) : ''
  const when = day && time ? `${day} at ${time}` : day || time
  if (!when) return who
  return who ? `${who} · ${when}` : when
}

/** Hours of quiet between turns, on one day, before a "3 hours later" line goes between them. */
export const PAUSE_HOURS = 3

/** "3 hours later" when `to` comes at least `PAUSE_HOURS` after `from` on the same day; a new day has its date header. */
export function pauseLabel(from: string | null | undefined, to: string | null | undefined): string | null {
  if (!from || !to) return null
  const start = new Date(from), end = new Date(to)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null
  if (start.toDateString() !== end.toDateString()) return null
  const hours = Math.floor((end.getTime() - start.getTime()) / 3_600_000)
  return hours >= PAUSE_HOURS ? `${hours} hours later` : null
}

/** "Reverted 3 turns" when the files went back too, "Rewound 3 turns · files kept" when only the conversation did. */
export function rewindLabel(count: number, filesRestored: boolean): string {
  const turns = count > 0 ? ` ${count} ${count === 1 ? 'turn' : 'turns'}` : ''
  return filesRestored ? `Reverted${turns}` : `Rewound${turns} · files kept`
}

// ---- the jump list ----

export interface EventEntry {
  /** The transcript row's key. */
  key: string
  label: string
  at?: string
}

export interface RowJump {
  threadId: string
  key: string
  generation: number
}

const EMPTY: readonly EventEntry[] = []
const published = new Map<string, { threadId: string; entries: readonly EventEntry[] }>()
const jumps = new Map<string, RowJump>()
const listeners = new Set<() => void>()
let generation = 0
const notify = () => { for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

function sameEntries(a: readonly EventEntry[], b: readonly EventEntry[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i]!.key !== b[i]!.key || a[i]!.label !== b[i]!.label) return false
  return true
}

/** The transcript's event rows for one pane, oldest first; called when its rows change. */
export function publishEvents(paneId: string, threadId: string | null, entries: readonly EventEntry[]) {
  const current = published.get(paneId)
  if (!threadId) { if (current) { published.delete(paneId); notify() } return }
  if (current?.threadId === threadId && sameEntries(current.entries, entries)) return
  published.set(paneId, { threadId, entries })
  notify()
}

/** The event rows the transcript in this pane shows for `threadId`. */
export function useThreadEvents(paneId: string, threadId: string): readonly EventEntry[] {
  return useSyncExternalStore(subscribe, () => {
    const current = published.get(paneId)
    return current?.threadId === threadId ? current.entries : EMPTY
  })
}

export function requestRowJump(paneId: string, threadId: string, key: string) {
  jumps.set(paneId, { threadId, key, generation: ++generation })
  notify()
}

export function useRowJump(paneId: string): RowJump | null {
  return useSyncExternalStore(subscribe, () => jumps.get(paneId) ?? null)
}
