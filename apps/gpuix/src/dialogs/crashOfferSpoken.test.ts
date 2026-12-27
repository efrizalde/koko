import { expect, test } from 'bun:test'
import { CRASH_OFFER_BODY, CRASH_OFFER_TITLE, crashOfferSpoken } from './crashOfferSpoken.ts'

test('crash offer speaks its visible words and choices once offered', () => {
  expect(crashOfferSpoken(false)).toBe('')
  // Answered before the fill lands: the offer stays silent.
  expect(crashOfferSpoken(true, true)).toBe('')
  expect(crashOfferSpoken(true)).toBe(
    'Koko closed unexpectedly. Last time, Koko hit a problem and had to close. A report with the crash details and the end of the app log attached would help fix it. You can read exactly what would be sent, with anything personal already removed, before deciding. Report a bug, or choose Not now.',
  )
  // The spoken line is built from the rendered words, so the two cannot drift.
  expect(crashOfferSpoken(true).startsWith(`${CRASH_OFFER_TITLE}. ${CRASH_OFFER_BODY} `)).toBe(true)
})
