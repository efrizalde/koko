// The palette's status tabs (#440): Active / Archived / All over its thread
// results. Pure logic `Palette.tsx` draws: the tab order and its keyboard
// step, which threads each tab may list, and how archived threads fetched
// from several machines merge into one bounded, deduplicated list.
import { isChildThread, isInboundThread } from '../../../../packages/koko-client/src/subagents.ts'
import type { Thread, ThreadSearchHit } from '../../../../packages/koko-client/src/types.ts'

export type PaletteStatusTab = 'active' | 'archived' | 'all'

/** Left to right, as drawn. The palette opens on the first, every time. */
export const PALETTE_STATUS_TABS: readonly { value: PaletteStatusTab; label: string }[] = [
  { value: 'active', label: 'Active' },
  { value: 'archived', label: 'Archived' },
  { value: 'all', label: 'All' },
]

export const DEFAULT_PALETTE_TAB: PaletteStatusTab = 'active'

/** How many archived threads one palette open browses or searches, across machines. */
export const PALETTE_ARCHIVED_LIMIT = 40

/** One step between tabs, stopping at either end instead of wrapping. */
export function nextPaletteStatusTab(tab: PaletteStatusTab, step: 1 | -1): PaletteStatusTab {
  const at = PALETTE_STATUS_TABS.findIndex((entry) => entry.value === tab)
  const next = Math.max(0, Math.min(PALETTE_STATUS_TABS.length - 1, at + step))
  return PALETTE_STATUS_TABS[next]!.value
}

/**
 * The tab step a key means inside the palette: Ctrl+Tab forward,
 * Ctrl+Shift+Tab back. The window's own Ctrl+Tab (cycling in-thread tabs)
 * already stands down while the palette is open (`nav/keys.ts`), so the
 * chord is the palette's to own; plain Tab keeps moving focus.
 */
export function paletteTabStep(event: { key?: string; modifiers?: { ctrl?: boolean; shift?: boolean; cmd?: boolean; alt?: boolean } }): 1 | -1 | null {
  const m = event.modifiers
  if (event.key !== 'tab' || !m?.ctrl || m.cmd || m.alt) return null
  return m.shift ? -1 : 1
}

export type PaletteHit = ThreadSearchHit & { machineId?: string }
type PaletteThread = Thread & { machineId?: string }

export function paletteThreadId(thread: PaletteThread) {
  return thread.machineId ? 'thread:' + thread.machineId + ':' + thread.id : 'thread:' + thread.id
}

/** Include older matches beyond the loaded list, preferring live status for a listed row. */
export function activePaletteThreads(threads: readonly PaletteThread[], messages?: ReadonlyMap<string, PaletteHit>): PaletteThread[] {
  const active = threads.filter((thread) => thread.status !== 'archived')
  if (messages?.size) {
    const listed = new Set(threads.map(paletteThreadId))
    for (const [key, hit] of messages) {
      if (!listed.has(key) && hit.thread.status !== 'archived') active.push({ ...hit.thread, machineId: hit.machineId })
    }
  }
  return active
}

/** Match messages to the owning machine's row, even if two machines share an id. */
export function paletteMessageHits(entries: readonly PaletteHit[]) {
  const hits = new Map<string, PaletteHit>()
  for (const entry of entries) {
    const { thread, machineId } = entry
    if (thread.status === 'archived' || isChildThread(thread) || isInboundThread(thread) || entry.matched_seq == null) continue
    hits.set(machineId ? 'thread:' + machineId + ':' + thread.id : 'thread:' + thread.id, entry)
  }
  return hits
}

/**
 * Archived threads fetched from the local daemon and other machines, as one
 * list: archived only, no subagent or inbound rows, deduplicated per
 * machine (thread ids are unique per machine, not across them), most
 * recently active first, bounded.
 */
export function mergeArchivedPaletteThreads(entries: readonly PaletteHit[], limit = PALETTE_ARCHIVED_LIMIT): PaletteHit[] {
  const seen = new Set<string>()
  const merged: PaletteHit[] = []
  for (const entry of entries) {
    const { thread } = entry
    if (thread.status !== 'archived' || isChildThread(thread) || isInboundThread(thread)) continue
    const key = `${entry.machineId ?? ''}:${thread.id}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(entry)
  }
  return merged.sort((a, b) => b.thread.updated_at.localeCompare(a.thread.updated_at)).slice(0, limit)
}

/** The All tab's thread order: active and archived mixed by activity, newest first. */
export function byPaletteActivity<T extends { updated_at: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => b.updated_at.localeCompare(a.updated_at))
}

/** Per-tab match counts for a query; All is the two statuses together. */
export function paletteStatusCounts(active: number, archived: number): Record<PaletteStatusTab, number> {
  return { active, archived, all: active + archived }
}
