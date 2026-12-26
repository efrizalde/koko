// What a screen reader hears in the Thread goal dialog (`Goal.tsx`).
// Loading, the over-limit line, and a failed load, save, or clear land
// as plain labels, and Save only swaps its button to a busy state, so
// each speaks here. The error speaks word for word from the same value
// the dialog renders. The over-limit line stays stable without the
// character count, so typing past the limit cannot re-announce on
// every keystroke. The token estimate stays browsable for the same
// reason. Success closes the dialog, so the busy line is its last word.
export type GoalAction = 'save' | 'pause' | 'resume' | 'clear'

export function goalSpoken(input: {
  error: string
  action: GoalAction | null
  over: boolean
  loading: boolean
}): string {
  const line = input.error.trim()
    ? input.error.trim()
    : input.action === 'save'
      ? 'Saving the goal.'
      : input.action === 'pause'
        ? 'Pausing the goal.'
        : input.action === 'resume'
          ? 'Resuming the goal.'
          : input.action === 'clear'
            ? 'Clearing the goal.'
            : input.over
              ? 'Goal is too long. Shorten it to save.'
              : input.loading
                ? 'Loading the goal.'
                : ''
  if (!line) return ''
  return /[.!?]$/.test(line) ? line : `${line}.`
}
