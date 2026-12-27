export interface NotesPaneSection {
  label: string
  /** Every note in the section, not only the rows the dock shows. */
  count: number
  /** Rows the dock shows for the section, after its caps. */
  shown: number
}

export interface NotesPaneGroup {
  key: string
  label: string
  count: number
}

/**
 * Spoken sections from every note, with shown rows taken from the
 * capped list. A category entirely past the cap still names its count
 * with zero shown, so the spoken total never drops it.
 */
export function notesPaneSpokenSections(pinned: { count: number; shown: number }, all: NotesPaneGroup[], shown: ReadonlyMap<string, number>): NotesPaneSection[] {
  const recentOnly = all.length === 1 && all[0]?.key === 'other'
  return [
    { label: 'Pinned', count: pinned.count, shown: pinned.shown },
    ...all.map((group) => ({ label: recentOnly ? 'Recent' : group.label, count: group.count, shown: shown.get(group.key) ?? 0 })),
  ]
}

/**
 * Refill identity for one settled line. The thread identity includes
 * its machine, since thread ids are unique per machine only: switching
 * to the same thread id on another machine clears and refills even
 * when the scope and counts, and so the line, match.
 */
export function notesPaneSpokenKey(threadIdentity: string, spoken: string): string {
  return `${threadIdentity}\0${spoken}`
}

/**
 * Spoken summary for the Notes dock pane. Loading stays silent beside
 * the Working row and a failed load with no rows stays silent beside
 * its alert. Settled rows speak counts by section, so a note pinning,
 * moving category, or leaving re-announces, while titles, previews,
 * and relative times stay browsable and cannot re-announce on a poll.
 * The scope name is in the line, and the pane refills it on a thread
 * change, so switching threads re-announces even when the counts and
 * scope happen to match.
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
