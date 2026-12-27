export interface NotesPaneSection {
  label: string
  /** Every note in the section, not only the rows the dock shows. */
  count: number
  /** Rows the dock shows for the section, after its caps. */
  shown: number
}

/**
 * Spoken summary for the Notes dock pane. Loading stays silent beside
 * the Working row and a failed load with no rows stays silent beside
 * its alert. Settled rows speak counts by section, so a note pinning,
 * moving category, or leaving re-announces, while titles, previews,
 * and relative times stay browsable and cannot re-announce on a poll.
 * The scope name is in the line so switching threads re-announces even
 * when the counts happen to match.
 */
export function notesPaneSpoken(loaded: boolean, failed: boolean, scope: string, sections: NotesPaneSection[]): string {
  if (!loaded) return ''
  const total = sections.reduce((sum, section) => sum + section.count, 0)
  if (total === 0) return failed ? '' : `No other notes for ${scope}.`
  const shown = sections.reduce((sum, section) => sum + section.shown, 0)
  const parts = sections.filter((section) => section.count > 0).map((section) => `${section.label} ${section.count}`)
  const capped = shown < total ? ` Showing ${shown} of ${total}.` : ''
  return `${total} other ${total === 1 ? 'note' : 'notes'} for ${scope}.${capped} ${parts.join(', ')}.`
}
