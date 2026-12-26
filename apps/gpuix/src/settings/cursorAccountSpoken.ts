// Spoken line for the Cursor account section in Settings. The account
// description swaps in silence when sign-in starts or lands, sign-out
// finishes, or a check fails, and the line is plain text with no live
// role and no toast beside it. The signing-in line stays stable while
// the page polls, so progress wording cannot re-announce every poll.
export function cursorAccountSpoken(input: {
  installed: boolean
  signingIn: boolean
  email: string | null | undefined
  account: string | null | undefined
  error: string
}): string {
  if (input.error) return /[.!?]$/.test(input.error) ? input.error : `${input.error}.`
  if (!input.installed) return ''
  if (input.signingIn) return 'Signing in to Cursor. Finish signing in in your browser.'
  if (input.email) return `Signed in as ${input.email}.`
  if (input.account === 'api_key') return 'Signed in with CURSOR_API_KEY.'
  return 'Sign in with your Cursor account to run Cursor here.'
}
