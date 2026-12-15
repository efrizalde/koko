// Undo for sidebar state changes (#47): pin, unpin, snooze, wake, settle,
// archive and discard-draft each show a five-second toast with an Undo action,
// and ⌘Z (Ctrl+Z off macOS, outside text editing) runs the newest one. Every
// action registers its own entry, so repeated actions of the same kind stack
// instead of replacing each other; an entry expires with its toast.
import { toast } from '../shell/toasts.tsx'

export const UNDO_WINDOW_MS = 5000

interface UndoEntry {
  id: string
  expiresAt: number
  run: () => void
}

let entries: UndoEntry[] = []
let counter = 0

const prune = (now: number) => {
  entries = entries.filter((entry) => entry.expiresAt > now)
}

/** Show `title` with an Undo action (toast and shortcut) for five seconds. */
export function undoToast(title: string, run: () => void, now = Date.now()): string {
  prune(now)
  const id = `undo:${++counter}:${now}`
  const entry: UndoEntry = { id, expiresAt: now + UNDO_WINDOW_MS, run }
  entries.push(entry)
  toast(title, {
    id,
    duration: UNDO_WINDOW_MS,
    action: {
      label: 'Undo',
      onClick: () => {
        entries = entries.filter((e) => e !== entry)
        run()
      },
    },
    onClose: () => {
      entries = entries.filter((e) => e !== entry)
    },
  })
  return id
}

/** Run the newest unexpired Undo (the ⌘Z shortcut). True when one ran. */
export function runLatestUndo(now = Date.now()): boolean {
  prune(now)
  const entry = entries.pop()
  if (!entry) return false
  toast.dismiss(entry.id)
  entry.run()
  return true
}

/** Tests: how many Undo entries are live. */
export const pendingUndos = (now = Date.now()): number => {
  prune(now)
  return entries.length
}
