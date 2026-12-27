// Local user ordering for the sidebar's Pals grid: persisted in Koko's config directory
// so drag-and-drop and Move up / Move down survive restarts without changing daemon schemas.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { useSyncExternalStore } from 'react'
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { configDir } from '../environments/registry.ts'
import type { Rect } from '../drag/Ghost.tsx'

const ORDER_FILE = () => path.join(configDir(), 'pals-order.json')

function loadOrder(): string[] {
  try {
    const raw = JSON.parse(readFileSync(ORDER_FILE(), 'utf8')) as { order?: unknown }
    return Array.isArray(raw.order)
      ? raw.order.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : []
  } catch {
    return []
  }
}

function saveOrder(order: readonly string[]) {
  try {
    mkdirSync(configDir(), { recursive: true })
    const file = ORDER_FILE()
    writeFileSync(`${file}.tmp`, JSON.stringify({ order }))
    renameSync(`${file}.tmp`, file)
  } catch {
    // Best-effort local preference persistence.
  }
}

let customOrder: string[] = loadOrder()
const listeners = new Set<() => void>()

function publish(next: string[]) {
  customOrder = next
  saveOrder(next)
  for (const listener of listeners) listener()
}

export function getPalOrder(): readonly string[] {
  return customOrder
}

export function setPalOrder(next: readonly string[], persist = true) {
  const deduped = [...new Set(next.filter(Boolean))]
  if (persist) {
    publish(deduped)
  } else {
    customOrder = deduped
    for (const listener of listeners) listener()
  }
}

export function usePalOrder(): readonly string[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    () => customOrder,
  )
}

/**
 * Apply saved Pal ordering over the default list.
 * Saved IDs keep their exact relative order; newly created Pals not yet in `savedOrder`
 * append in their default order; deleted IDs in `savedOrder` are ignored.
 */
export function orderPals(defaultList: readonly Pal[], savedOrder: readonly string[]): Pal[] {
  if (savedOrder.length === 0) return [...defaultList]
  const rank = new Map<string, number>()
  savedOrder.forEach((id, index) => {
    if (!rank.has(id)) rank.set(id, index)
  })
  const defaultIndex = new Map<string, number>()
  defaultList.forEach((pal, index) => defaultIndex.set(pal.id, index))
  return [...defaultList].sort((a, b) => {
    const ra = rank.get(a.id)
    const rb = rank.get(b.id)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return (defaultIndex.get(a.id) ?? 0) - (defaultIndex.get(b.id) ?? 0)
  })
}

/** Move `palId` to `toIndex` inside `ids`, returning a new ID array. */
export function movePalInOrder(ids: readonly string[], palId: string, toIndex: number): string[] {
  const from = ids.indexOf(palId)
  if (from < 0 || ids.length < 2) return [...ids]
  const clamped = Math.max(0, Math.min(ids.length - 1, toIndex))
  if (clamped === from) return [...ids]
  const next = [...ids]
  next.splice(from, 1)
  next.splice(clamped, 0, palId)
  return next
}

/** Move `palId` one step earlier (`-1`) or later (`+1`) in the grid order. */
export function stepPalInOrder(ids: readonly string[], palId: string, delta: -1 | 1): string[] {
  const from = ids.indexOf(palId)
  if (from < 0) return [...ids]
  return movePalInOrder(ids, palId, from + delta)
}

/** Commit moving `palId` to `toIndex` and persist the resulting order. */
export function commitMovePal(visibleIds: readonly string[], palId: string, toIndex: number): void {
  const next = movePalInOrder(visibleIds, palId, toIndex)
  if (next.length === visibleIds.length && next.every((id, i) => id === visibleIds[i])) return
  // Preserve any hidden/offscreen IDs from the previous order that aren't in `visibleIds`.
  const visibleSet = new Set(next)
  const tail = customOrder.filter((id) => !visibleSet.has(id))
  publish([...next, ...tail])
}

/** Commit moving `palId` up (`-1`) or down (`+1`) one position in the grid. */
export function commitStepPal(visibleIds: readonly string[], palId: string, delta: -1 | 1): void {
  const from = visibleIds.indexOf(palId)
  if (from < 0) return
  commitMovePal(visibleIds, palId, from + delta)
}

/** Pick the grid slot index for a pointer `(x, y)` against measured Pal card rects. */
export function gridTargetIndex(slots: readonly { id: string; rect: Rect }[], x: number, y: number): number {
  if (slots.length === 0) return -1
  for (let i = 0; i < slots.length; i++) {
    const r = slots[i]!.rect
    if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) return i
  }
  let best = 0
  let bestDist = Infinity
  for (let i = 0; i < slots.length; i++) {
    const r = slots[i]!.rect
    const cx = r.x + r.width / 2
    const cy = r.y + r.height / 2
    const dist = Math.hypot(x - cx, y - cy)
    if (dist < bestDist) {
      bestDist = dist
      best = i
    }
  }
  return best
}
