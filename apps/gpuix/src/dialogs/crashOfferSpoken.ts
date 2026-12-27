// What a screen reader hears when the crash offer opens (`CrashOffer.tsx`).
// The dialog appears on its own at startup and its card carries no accessible
// name, so the title, the offer, and the two choices speak once from a polite
// live region that mounts empty and fills after a beat. Answering or leaving
// before it fills cancels it, so the offer never speaks after the choice. The
// words are the visible ones, shared from here so they cannot drift. The
// draft itself never speaks: its title and body stay in the report sheet,
// where they can be read before anything is sent.
export const CRASH_OFFER_TITLE = 'Koko closed unexpectedly'
export const CRASH_OFFER_BODY =
  'Last time, Koko hit a problem and had to close. A report with the crash details and the end of the app log attached would help fix it. You can read exactly what would be sent, with anything personal already removed, before deciding.'

export function crashOfferSpoken(offered: boolean, answered = false): string {
  if (!offered || answered) return ''
  return `${CRASH_OFFER_TITLE}. ${CRASH_OFFER_BODY} Report a bug, or choose Not now.`
}
