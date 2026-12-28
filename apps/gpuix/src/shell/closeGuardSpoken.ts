// What a screen reader hears in the close guard (`CloseGuard.tsx`). The
// dialog appears on its own when the window close is asked about, and its
// busy and error lines were plain labels, so the question, the busy line,
// and the exact failure speak here. The file and thread rows stay
// browsable. Closing or cancelling speaks nothing: the window goes, or
// the dialog leaves and focus returns where it was.
export function closeGuardSpoken(input: {
  title: string
  body: string
  busy: string | null
  error: string
}): string {
  if (input.error) return input.error
  if (input.busy) return input.busy
  const title = /[?.!]$/.test(input.title) ? input.title : `${input.title}.`
  return `${title} ${input.body}`
}
