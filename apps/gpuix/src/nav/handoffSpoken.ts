// What a screen reader hears in the hand off dialog (`Handoff.tsx`).
// Picking an agent only swapped the row arrow for a spinner, and a failure
// landed as a plain label, so each speaks here. The agent name is pinned
// at the press, and the failure line speaks word for word from the same
// value the dialog renders. Success closes the dialog and opens the new
// thread, so the busy line is its last word.
export function handoffSpoken(input: {
  error: string | null
  busyName: string | null
}): string {
  const line = input.error?.trim()
    ? input.error.trim()
    : input.busyName
      ? `Handing off to ${input.busyName}`
      : ''
  if (!line) return ''
  return /[.!?]$/.test(line) ? line : `${line}.`
}
