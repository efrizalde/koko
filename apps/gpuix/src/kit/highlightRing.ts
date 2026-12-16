// The keyboard-highlighted row in a list (#740): the palette, the recent
// thread switcher, and the sidebar's virtualized rows. The highlight fill,
// the hover fill, and the current thread's fill all resolve to the same
// faint ink wash, so a background alone cannot say which row Enter opens.
// The highlighted row therefore also carries a 2 px ring in the theme's
// focus colour, matching the kit's 2 px focus-visible ring on controls.
// The ring is an inset shadow, never a border or outline: row size does
// not change, nothing overlaps the neighbouring rows, and a virtualized
// or scrolling list cannot clip it at its edge. Drag-over highlights are
// overlays painted above the rows, so they still win while dragging.
import type { Theme } from '../theme.ts'

/** The 2 px inset focus ring for the row the keyboard highlight sits on. */
export const highlightRing = (t: Theme) => [
  { offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 2, color: t.v('--color-border-focus'), inset: true },
]

/**
 * A list row's highlight paint. The current row keeps its background; the
 * keyboard-highlighted row keeps that same background and adds the ring,
 * so the two stay tellable apart side by side in either theme, including
 * when the highlight lands on the current row itself. Exactly one row is
 * ever highlighted: callers drive hover and arrow keys into the same
 * highlight state, so the ring and Enter always agree.
 */
export function rowHighlightStyle(t: Theme, state: { highlighted?: boolean; current?: boolean }) {
  if (!state.highlighted && !state.current) return {}
  return {
    backgroundColor: t.v('--sidebar-accent-active'),
    ...(state.highlighted ? { boxShadow: highlightRing(t) } : {}),
  }
}
