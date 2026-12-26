// What a screen reader hears in the move bar (`MoveBar.tsx`). The banner
// words land as a plain label and Keep here only spun its button, so the
// banner speaks here and the running keep speaks by the machine pinned at
// press. Success and failure keep their toasts as the single spoken result,
// so the announcer goes quiet for that machine once a keep settles. The
// in-flight keep lives outside the bar, keyed by thread and machine:
// switching away and back, or a second pane on the same thread, stays busy
// and quiet, and only the pane that pressed speaks the keep.
export interface MoveBarKeep {
  originId: string
  machineName: string
  force: boolean
}

export interface MoveBarSpokenEntry {
  keep: MoveBarKeep | null
  settledMachine: string | null
}

const entries = new Map<string, MoveBarSpokenEntry>()
const listeners = new Set<() => void>()
const notify = () => { for (const listener of listeners) listener() }

export function subscribeMoveBarKeeps(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function moveBarEntry(key: string): MoveBarSpokenEntry | null {
  return entries.get(key) ?? null
}

/** Start a keep for this identity. False when one is already running. */
export function beginMoveBarKeep(key: string, keep: MoveBarKeep): boolean {
  if (entries.get(key)?.keep) return false
  entries.set(key, { keep, settledMachine: null })
  notify()
  return true
}

export function endMoveBarKeep(key: string, originId: string): void {
  const entry = entries.get(key)
  if (!entry?.keep || entry.keep.originId !== originId) return
  entries.set(key, { keep: null, settledMachine: entry.keep.machineName })
  notify()
}

export function moveBarSpoken(input: {
  bannerText: string
  bannerState: 'departing' | 'departed'
  machineName: string
  uncertain: boolean
  entry: MoveBarSpokenEntry | null
  originId: string
}): string {
  const keep = input.entry?.keep
  if (keep) {
    if (keep.originId !== input.originId) return ''
    return keep.force
      ? `Keeping this thread here anyway. Asking ${keep.machineName} to give it back.`
      : `Asking ${keep.machineName} to give this thread back.`
  }
  if (input.entry?.settledMachine === input.machineName && (input.uncertain || input.bannerState === 'departed')) return ''
  return input.bannerText.replace(/…$/, '.')
}
