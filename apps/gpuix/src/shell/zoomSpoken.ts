// What a screen reader is told when the interface size readout shows. The
// visible pill mounts with its text and leaves after a second, so it cannot
// be the live region itself: the shell announcer in `ZoomPill.tsx` stays
// mounted and speaks this line instead. Each press is a fresh attempt, so
// pressing again at the largest or smallest size, where the text does not
// change, still answers. A newer press replaces a pending line, so rapid
// presses coalesce to the size they land on instead of queueing stale sizes.
import type { ZoomAnnouncement } from './uiZoom.ts'

export type ZoomSpoken = { attempt: number; text: string }

/** The readout's words, exactly as the pill shows them (`formatZoom` in `uiZoom.ts`). */
export const zoomSpokenLine = (announcement: ZoomAnnouncement): string => {
  const size = `${Math.round(announcement.zoom * 100)}%`
  return announcement.limit ? `${size} · Largest that fits` : size
}

/** The next line to speak for a press, replacing any line still pending. */
export const nextZoomSpoken = (current: ZoomSpoken | null, announcement: ZoomAnnouncement): ZoomSpoken => ({
  attempt: (current?.attempt ?? 0) + 1,
  text: zoomSpokenLine(announcement),
})
