// What a screen reader hears in the Snooze thread dialog (`Snooze.tsx`).
// A preset, custom time, or Wake now only disabled the controls while it
// ran, and an unreadable custom time landed as a plain label, so each
// speaks here. The invalid line speaks word for word from the same value
// the dialog renders. Success and failure keep their toasts as the
// single spoken source for the result, so the busy line is the dialog's
// last word before it closes or clears.
export type SnoozeAction = 'snooze' | 'wake'

export function snoozeSpoken(input: {
  error: string
  action: SnoozeAction | null
}): string {
  const line = input.error.trim()
    ? input.error.trim()
    : input.action === 'snooze'
      ? 'Snoozing the thread.'
      : input.action === 'wake'
        ? 'Waking the thread.'
        : ''
  if (!line) return ''
  return /[.!?]$/.test(line) ? line : `${line}.`
}
