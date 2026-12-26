// What a screen reader hears in the Add a secret dialog
// (`AddSecret.tsx`). The target check, the name rule, and a failed save
// land as plain labels, and Save only swaps its button to a busy state,
// so each speaks here word for word from the same values the dialog
// renders. The secret value itself never speaks. A saved secret keeps
// its success toast as the single spoken source.
export function addSecretSpoken(input: {
  error: string
  busy: boolean
  savingName: string
  invalidName: boolean
  message: string | null
}): string {
  const line = input.error.trim()
    ? input.error.trim()
    : input.busy
      ? `Saving ${input.savingName}.`
      : input.invalidName
        ? 'Use capital letters, digits and underscores, and do not start with a digit.'
        : (input.message ?? '').trim()
  if (!line) return ''
  return /[.!?]$/.test(line) ? line : `${line}.`
}
