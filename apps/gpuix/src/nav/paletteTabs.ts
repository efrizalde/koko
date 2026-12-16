// The palette's status tabs (#440): Active / Archived / All over its thread
// results. Pure logic `Palette.tsx` draws: the tab order and its keyboard
// step, which threads each tab may list, and how archived threads fetched
// from several machines merge into one bounded, deduplicated list.
import { isChildThread, isInboundThread } from '../../../../packages/koko-client/src/subagents.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'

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

/** The threads the Active tab may list: never an archived one, from any machine. */
export function activePaletteThreads<T extends Pick<Thread, 'status'>>(threads: readonly T[]): T[] {
  return threads.filter((thread) => thread.status !== 'archived')
}

/** An archived thread and the machine that owns it (unset for the machine the user is at). */
export interface ArchivedPaletteThread {
  thread: Thread
  machineId?: string
  /** The matched message's identity when a message matched (#734); absent for title/browse hits. */
  matched_seq?: number | null
  matched_item_id?: string | null
}

/**
 * Archived threads fetched from the local daemon and other machines, as one
 * list: archived only, no subagent or inbound rows, deduplicated per
 * machine (thread ids are unique per machine, not across them), most
 * recently active first, bounded.
 */
export function mergeArchivedPaletteThreads(entries: readonly ArchivedPaletteThread[], limit = PALETTE_ARCHIVED_LIMIT): ArchivedPaletteThread[] {
  const seen = new Set<string>()
  const merged: ArchivedPaletteThread[] = []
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
