// Reading the web view placement log (`KOKO_WEBVIEW_PLACE_LOG`, written by `webHost.place`/`hide` in
// `src/native/webview.ts`): the pure half of the visual-send check, kept apart so it can be unit tested
// without a window.

export interface PlaceRect { x: number; y: number; width: number; height: number }

export interface PlaceEntry {
  at?: number
  op: string
  id: string
  rect?: PlaceRect
  clip?: PlaceRect
  visible?: boolean
  slot?: string
}

/** Parse the JSONL placement log, skipping blank and torn lines (the app may be mid-append). */
export function parsePlaceLog(text: string): PlaceEntry[] {
  const entries: PlaceEntry[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const entry = JSON.parse(line) as PlaceEntry
      if (entry && typeof entry.op === 'string' && typeof entry.id === 'string') entries.push(entry)
    } catch { /* A torn final line; the next read sees it whole. */ }
  }
  return entries
}

/** The last thing the host was told about one document: a placement, or a hide. */
export function lastPlacement(entries: PlaceEntry[], id: string): PlaceEntry | undefined {
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i]!.id === id) return entries[i]
  return undefined
}

/** Whether two rects agree within `tolerance` pixels on every edge (layout rounds to whole pixels per frame). */
export function rectsMatch(a: PlaceRect, b: PlaceRect, tolerance = 2): boolean {
  return Math.abs(a.x - b.x) <= tolerance && Math.abs(a.y - b.y) <= tolerance
    && Math.abs(a.width - b.width) <= tolerance && Math.abs(a.height - b.height) <= tolerance
}

/**
 * The verdict the check waits for: the document's last placement is a visible `place` whose rect matches the
 * slot's current bounds. A trailing `hide`, a stale rect from before a relayout, or no placement at all fails.
 */
export function placementOnSlot(entries: PlaceEntry[], id: string, slot: PlaceRect, tolerance = 2): boolean {
  const last = lastPlacement(entries, id)
  return !!last && last.op === 'place' && last.visible !== false && !!last.rect && rectsMatch(last.rect, slot, tolerance)
}
