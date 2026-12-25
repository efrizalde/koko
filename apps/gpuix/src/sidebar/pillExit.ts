// How the below-the-fold pill leaves: it shrinks into the thread it named once that row is on screen.
import type { Exit } from '../motion/Presence.tsx'
import { EASE } from '../motion/tokens.ts'

type Box = { x: number; y: number; width: number; height: number } | null | undefined

/** Centre of a thread row's status glyph, in from its right edge (`sidebar/rows.tsx`: `right: 6`, 15 px wide). */
const GLYPH_INSET = 14

const FADE: Exit = { to: { opacity: 0, scale: 0.98 }, duration: 0.15, ease: EASE.linear }

/**
 * `pill` flies to `row`'s unread mark while shrinking away. With the row not in `view` (the thread was read elsewhere,
 * its group collapsed, the view switched) there is nothing to fly to, so it fades where it is.
 */
export function pillExit(pill: Box, row: Box, view: Box): Exit {
  if (!pill || !row || !view) return FADE
  const y = row.y + row.height / 2
  if (y < view.y || y > view.y + view.height) return FADE
  return {
    to: { opacity: 0, scale: 0.08, translateX: row.x + row.width - GLYPH_INSET - (pill.x + pill.width / 2), translateY: y - (pill.y + pill.height / 2) },
    // Longer than a dismissal: the flight is the point, and `inOut` keeps it visible through the middle.
    duration: 0.28,
    ease: EASE.inOut,
  }
}
