// What a screen reader hears in the Tools server sheet (`Tools.tsx`).
// Saving, adding, and removing only spin or disable their buttons, the
// validation line is plain text, and recent calls land as plain lines,
// so each speaks here. The validation line wins, word for word. A busy
// action names the server pinned at press, so editing the name field
// mid-flight cannot rename it. Recent calls speak their state, with the
// lines themselves left browsable in the sheet. A failed save or remove
// clears the busy line: the problem alert in the sheet is its single
// spoken source, and a standing recent-calls line returning beside it
// names a different fact.
export type ServerSheetAction = { kind: 'save' | 'add' | 'remove'; name: string }
export type ServerSheetRecent = { state: 'loading' } | { state: 'empty' } | { state: 'shown'; count: number }

export function toolsServerSheetSpoken(input: {
  problem: string
  action: ServerSheetAction | null
  recent: ServerSheetRecent | null
}): string {
  const problem = input.problem.trim()
  if (problem) return `${problem}${/[.!?]$/.test(problem) ? '' : '.'}`
  if (input.action) {
    const verb = input.action.kind === 'save' ? 'Saving' : input.action.kind === 'add' ? 'Adding' : 'Removing'
    return `${verb} ${input.action.name}.`
  }
  if (!input.recent) return ''
  if (input.recent.state === 'loading') return 'Reading recent calls.'
  if (input.recent.state === 'empty') return 'No calls yet.'
  return `Recent calls: ${input.recent.count} shown.`
}
