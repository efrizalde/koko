// What a screen reader hears when the outside-file dialog opens
// (`OutsideFileDialog.tsx`). The dialog takes focus, but its title and
// choices are plain labels, so the question itself never spoke. One
// polite live region outside the dialog exit now mounts empty and fills
// after a beat with the exact title and footer choices.
//
// Each request object is its own question, even when the same path is
// asked about again. Answering or replacing a question before the fill
// silences it. A filled line stays for the hold below across answering
// and the next question, then clears before the next fill, so a fast
// answer cannot cut the announcement off.
import { outsideChoices, type OutsideChoice, type OutsideRequest } from './outsideFile.ts'

export const OUTSIDE_FILE_CHOICE_LABEL: Record<OutsideChoice, string> = {
  once: 'Open once',
  folder: 'Always allow this folder',
}

export const outsideFileTitle = (path: string) => `Open ${path} read-only?`

/** The dialog's own words, with choices in footer order. */
export function outsideFileSpokenLine(request: Pick<OutsideRequest, 'path' | 'scratch' | 'folder'>): string {
  const [first, second] = outsideChoices(request)
  const choices = ['Cancel', ...(second ? [OUTSIDE_FILE_CHOICE_LABEL[second]] : []), OUTSIDE_FILE_CHOICE_LABEL[first!]]
  return `${outsideFileTitle(request.path)} Choices: ${choices.join(', ')}.`
}

const ids = new WeakMap<object, number>()
let nextId = 1

export function outsideFileSpokenKey(request: object): number {
  let id = ids.get(request)
  if (id === undefined) {
    id = nextId++
    ids.set(request, id)
  }
  return id
}

interface OutsideFileEntry {
  line: string
  delivered: boolean
  answered: boolean
}

export const OUTSIDE_FILE_SPOKEN_HOLD_MS = 600
const MAX_ENTRIES = 64
const entries = new Map<number, OutsideFileEntry>()
let lastDeliveredAt = 0

function remember(key: number, entry: OutsideFileEntry): void {
  entries.delete(key)
  entries.set(key, entry)
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) break
    entries.delete(oldest)
  }
}

/** How long before this line may fill, or null when it must stay silent. */
export function outsideFileSpokenDelay(key: number, line: string, now = Date.now()): number | null {
  const entry = entries.get(key)
  if (entry?.answered) return null
  if (entry?.delivered && entry.line === line) return null
  // Fill only after the previous line has held, cleared, and sat empty
  // for a beat, so the same words announce again.
  return Math.max(50, lastDeliveredAt + OUTSIDE_FILE_SPOKEN_HOLD_MS + 50 - now)
}

/** How long the last filled line must stay in the live region. */
export function outsideFileSpokenHoldRemaining(now = Date.now()): number {
  return Math.max(0, lastDeliveredAt + OUTSIDE_FILE_SPOKEN_HOLD_MS - now)
}

export function deliverOutsideFileSpoken(key: number, line: string, now = Date.now()): void {
  if (entries.get(key)?.answered) return
  remember(key, { line, delivered: true, answered: false })
  lastDeliveredAt = now
}

/** Answering before the fill silences this question. */
export function answerOutsideFileSpoken(key: number): void {
  const entry = entries.get(key)
  remember(key, { line: entry?.line ?? '', delivered: entry?.delivered ?? false, answered: true })
}

export function resetOutsideFileSpoken(): void {
  entries.clear()
  lastDeliveredAt = 0
}
