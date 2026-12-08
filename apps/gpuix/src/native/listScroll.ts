// Reading a list's logical scroll position. Off macOS `getListScrollTop` is a call into GPUI's UI thread that waits
// up to 2 s for the answer; a modal OS dialog (the Windows folder picker) can starve that thread, and the call then
// throws. A throw from a native event handler used to replace the whole app, so every waited read goes through here.

/** Off macOS a waited read costs a UI-thread round trip: take the position from the list's own layout observation. */
export const OBSERVED_SCROLL = process.platform !== 'darwin'

type ListNative = { getListScrollTop?: (id: number) => number[] | null }
let warned = false

/** `[itemIndex, offsetPx, …]`, or null when the list is not there, the build has no query or the UI thread did not answer in time. */
export function listScrollTop(renderer: object, id: number): number[] | null {
  try {
    return (renderer as ListNative).getListScrollTop?.(id) ?? null
  } catch (error) {
    // Unknown, not wrong: callers skip their adjustment and the next observation catches up.
    if (!warned) { warned = true; console.warn('[list-scroll] position unavailable:', error instanceof Error ? error.message : error) }
    return null
  }
}
