// What a screen reader is told when a toast shows. Toasts carry copy
// confirmations and failures that otherwise speak nothing, so the newest
// toast is read once through the live region in `toasts.tsx`. Progress
// toasts stay silent: their text ticks, and ticks are not announcements.
export interface ToastAnnouncementItem {
  key: string
  /** Shows of this card. An identical stable id re-show keeps `key`, so the count gives that announcement a fresh identity. */
  shows: number
  title: string
  description?: string
  progress?: number
  leaving: boolean
}

/** The newest toast worth speaking, as one line, or null when none is. */
export function latestToastAnnouncement(
  items: readonly ToastAnnouncementItem[],
): { key: string; text: string } | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.leaving || item.progress !== undefined) continue
    const title = item.title.trim()
    const description = item.description?.trim()
    if (!title && !description) continue
    const text = !description ? title : !title ? description : /[.!?…]$/.test(title) ? `${title} ${description}` : `${title}. ${description}`
    return { key: `${item.key}#${item.shows}`, text }
  }
  return null
}
