// What a screen reader hears for the thread note (`ThreadNote.tsx`).
// Saving only disabled the editor and changed the button words, success
// removed the Save button, and load or save failures landed as a plain
// label, so each speaks here. The failure line speaks word for word
// from the same value the section renders.
export function threadNoteSpoken(input: {
  error: string
  busy: boolean
  saved: boolean
}): string {
  const line = input.error.trim()
    ? input.error.trim()
    : input.busy
      ? 'Saving the note.'
      : input.saved
        ? 'Note saved.'
        : ''
  if (!line) return ''
  return /[.!?]$/.test(line) ? line : `${line}.`
}

// Busy, saved, and error belong to one note identity generation. The
// generation bumps on every thread or machine switch, so a status left
// by the previous note reads idle on the next one, and switching back
// starts a fresh generation instead of reviving the old status.
export interface ThreadNoteStatus {
  generation: number
  busy: boolean
  saved: boolean
  error: string
}

export function idleThreadNoteStatus(generation: number): ThreadNoteStatus {
  return { generation, busy: false, saved: false, error: '' }
}

export function threadNoteStatusFor(status: ThreadNoteStatus, generation: number): ThreadNoteStatus {
  return status.generation === generation ? status : idleThreadNoteStatus(generation)
}

export function updateThreadNoteStatus(
  status: ThreadNoteStatus,
  generation: number,
  patch: Partial<Omit<ThreadNoteStatus, 'generation'>>,
): ThreadNoteStatus {
  return { ...threadNoteStatusFor(status, generation), ...patch, generation }
}

// A save settling late writes only its own generation. Once the next
// note has a status of its own, the late result changes nothing there.
export function settleThreadNoteStatus(
  status: ThreadNoteStatus,
  generation: number,
  patch: Partial<Omit<ThreadNoteStatus, 'generation'>>,
): ThreadNoteStatus {
  return status.generation === generation ? { ...status, ...patch } : status
}
