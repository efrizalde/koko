// Spoken line for the Antigravity section in Settings. The terminal
// login description swaps in silence when sign-in lands or goes away,
// plain text with no live role and no toast beside it. Saving or
// removing the Gemini API key speaks while busy; the result keeps its
// toast as the single spoken source, so the settled line returning
// beside it names the login state still on screen.
export function antigravitySpoken(input: {
  available: boolean
  busy: 'save' | 'remove' | null
  signedIn: boolean
  email: string | null | undefined
}): string {
  if (!input.available) return ''
  if (input.busy === 'save') return 'Saving the Gemini API key.'
  if (input.busy === 'remove') return 'Removing the Gemini API key.'
  if (input.signedIn) return input.email ? `Signed in as ${input.email}.` : 'Signed in.'
  return 'Opens Antigravity in a terminal so you can finish in your browser.'
}
