// Message column width: a per-device reading preference. Standard is the
// long-standing 736px column; Wide scales it by a saved percent. Dragging the
// settings slider previews through `previewPercent` only, which is never
// written: commit saves, cancel/blur/lost capture clear the preview and the
// saved width stands again.
import { useSyncExternalStore } from 'react'
import { readPref, writePref } from '../platform/prefs.ts'

export const STANDARD_COLUMN = 736
export const GUTTER = 56

// Regular rows reserve the full gutter. Split rows reserve only 20px, so the
// centred column must leave room for the rail (20px inset, 28px hit area, 8px gap).
export function messageRailFits(compact: boolean, paneWidth: number, columnWidth: number): boolean {
  return !compact || paneWidth >= columnWidth + 2 * GUTTER
}

export const COLUMN_PERCENT_MIN = 80
export const COLUMN_PERCENT_MAX = 140
export const COLUMN_PERCENT_DEFAULT = 115

export type MessageLayout = 'standard' | 'wide'
export interface MessageColumnSetting { layout: MessageLayout; percent: number }
export const MESSAGE_COLUMN_DEFAULT: MessageColumnSetting = { layout: 'standard', percent: COLUMN_PERCENT_DEFAULT }

const PREF = 'transcript.columnWidth'
export const clampColumnPercent = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(COLUMN_PERCENT_MAX, Math.max(COLUMN_PERCENT_MIN, Math.round(value)))
    : COLUMN_PERCENT_DEFAULT

export function normalizeMessageColumn(value: unknown): MessageColumnSetting {
  if (!value || typeof value !== 'object') return { ...MESSAGE_COLUMN_DEFAULT }
  const record = value as Record<string, unknown>
  return {
    layout: record.layout === 'wide' ? 'wide' : 'standard',
    percent: clampColumnPercent(record.percent),
  }
}

/** The column a setting (and an in-flight slider preview, if any) produces. */
export function effectiveColumnWidth(setting: MessageColumnSetting, previewPercent: number | null = null): number {
  if (previewPercent !== null) return Math.round((STANDARD_COLUMN * clampColumnPercent(previewPercent)) / 100)
  return setting.layout === 'wide' ? Math.round((STANDARD_COLUMN * setting.percent) / 100) : STANDARD_COLUMN
}

export const isMessageColumnCustomized = (setting: MessageColumnSetting): boolean =>
  setting.layout !== MESSAGE_COLUMN_DEFAULT.layout || setting.percent !== MESSAGE_COLUMN_DEFAULT.percent

let current: MessageColumnSetting = normalizeMessageColumn(readPref<unknown>(PREF, MESSAGE_COLUMN_DEFAULT))
let preview: number | null = null
const listeners = new Set<() => void>()
const notify = () => { for (const listener of [...listeners]) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

export const messageColumnSetting = () => current
export const messageColumnPreview = () => preview
export const messageColumnWidth = () => effectiveColumnWidth(current, preview)

function save(next: MessageColumnSetting) {
  current = normalizeMessageColumn(next)
  preview = null
  writePref(PREF, current)
  notify()
}
export const setMessageLayout = (layout: MessageLayout) => save({ ...current, layout })
export const setMessageColumnPercent = (percent: number) => save({ layout: 'wide', percent: clampColumnPercent(percent) })
export const restoreMessageColumnDefault = () => save({ ...MESSAGE_COLUMN_DEFAULT })
/** Live slider preview; `null` cancels back to the saved width. Never persisted. */
export function previewMessageColumnPercent(percent: number | null) {
  const next = percent === null ? null : clampColumnPercent(percent)
  if (next === preview) return
  preview = next
  notify()
}

export function useMessageColumnWidth(): number {
  return useSyncExternalStore(subscribe, messageColumnWidth)
}
export function useMessageColumnSetting(): { setting: MessageColumnSetting; previewPercent: number | null } {
  const setting = useSyncExternalStore(subscribe, messageColumnSetting)
  const previewPercent = useSyncExternalStore(subscribe, messageColumnPreview)
  return { setting, previewPercent }
}
