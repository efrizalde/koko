// What a screen reader hears in the pasted-secret name form
// (`SecretCatch.tsx`). The target check, the name rule, and a failed store
// land as plain labels, and Store only swaps its button to a busy state, so
// each speaks here word for word from the same values the form renders. The
// key value itself never speaks. A stored key keeps the composer feedback
// line as the single spoken source.
/** A target check belongs to one workspace, name, and file. Switching any of them clears it. */
export function secretCatchCheckKey(workspace: { thread_id?: string; project_id?: string; machine_id?: string }, name: string, file: string): string {
  return JSON.stringify([workspace.machine_id ?? 'local', workspace.thread_id ?? '', workspace.project_id ?? '', name, file])
}

export function secretCatchSpoken(input: {
  error: string
  busy: boolean
  storingName: string
  storingFile: string
  invalidName: boolean
  message: string | null
}): string {
  const line = input.error.trim()
    ? input.error.trim()
    : input.busy
      ? `Storing ${input.storingName} in ${input.storingFile}.`
      : input.invalidName
        ? 'Use letters, digits and underscores, and start with a letter.'
        : (input.message ?? '').trim()
  if (!line) return ''
  return /[.!?]$/.test(line) ? line : `${line}.`
}
