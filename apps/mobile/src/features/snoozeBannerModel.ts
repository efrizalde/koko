// Pure layout rule for the snooze strip above the composer. No React
// Native imports, so node tests can import it.

/**
 * The narrowest the strip text may get before Return now and Change time
 * wrap below it. The wake line ends with the sending-cancels warning, so
 * the text wraps in full instead of ellipsizing: on a narrow phone the
 * actions move to their own row and the text takes the whole width.
 * Larger text needs a wider column before sharing the row, capped so the
 * minimum itself always fits a 320pt phone beside the moon glyph.
 */
export function snoozeTextMinWidth(scale: number): number {
  const usable = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return Math.max(160, Math.min(260, Math.round(200 * usable)));
}
