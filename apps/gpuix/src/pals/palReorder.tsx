// Native GPUIX drag-and-drop sorting for the 4-column Pals grid in the left sidebar.
// Follows the same pointer-capture overlay pattern as `sidebar/reorder.tsx`:
// - Starts after a 6px drag threshold so ordinary clicks still open the Pal cleanly
// - Tracks pointer across all 4 columns and multiple rows, highlighting the target slot
// - Renders a lifted Pal card ghost in `PalsLayer` and commits the new order on drop
// - Escape cancels cleanly without changing the order
import { useEffect, useSyncExternalStore } from 'react'
import type { EventPayload, NativeRenderer, PublicInstance } from '@gpuix/react'
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import type { Rect } from '../drag/Ghost.tsx'
import { leftCapture } from '../drag/leave.ts'
import { withAlpha } from '../kit/Switch.tsx'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { useGlass } from '../platform/glass.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { usePalMark } from './marks.tsx'
import { PalAvatar } from './PalAvatar.tsx'
import { commitMovePal, gridTargetIndex } from './palOrder.ts'

const THRESHOLD = 6

interface Slot {
  id: string
  rect: Rect
}

interface PalDrag {
  pal: Pal
  ids: readonly string[]
  slots: Slot[]
  fromIndex: number
  toIndex: number
  source: Rect
  grab: { x: number; y: number }
  x: number
  y: number
}

interface PendingDrag {
  pal: Pal
  ids: readonly string[]
  x: number
  y: number
  source: Rect
  renderer: NativeRenderer
}

const cardNodes = new Map<string, PublicInstance>()
let pending: PendingDrag | null = null
let current: PalDrag | null = null
let activeRenderer: NativeRenderer | null = null
let suppressedClick: { id: string; until: number } | null = null
const listeners = new Set<() => void>()

function publish(next: PalDrag | null) {
  current = next
  for (const listener of listeners) listener()
}

export function registerPalCardNode(palId: string, node: PublicInstance | null) {
  if (node) cardNodes.set(palId, node)
  else cardNodes.delete(palId)
}

/** True once immediately after a drag ends so the mouse-up click does not open the Pal. */
export function consumePalDrag(palId: string): boolean {
  pending = null
  if (!suppressedClick || suppressedClick.id !== palId) return false
  const yes = performance.now() <= suppressedClick.until
  suppressedClick = null
  return yes
}

export function beginPalDrag(
  pal: Pal,
  ids: readonly string[],
  event: EventPayload,
  renderer: NativeRenderer | null | undefined,
  source: Rect | null,
) {
  if (event.button !== 0 || event.x == null || event.y == null || !source || !renderer) return
  if (current || ids.length < 2) return
  pending = { pal, ids: [...ids], x: event.x, y: event.y, source: { ...source }, renderer }
}

export function endPalPending() {
  pending = null
}

function measureSlots(ids: readonly string[], renderer: NativeRenderer): Slot[] {
  const slots: Slot[] = []
  for (const id of ids) {
    const node = cardNodes.get(id)
    const rect = node ? renderer.getElementBounds?.(node.id) : null
    if (rect) slots.push({ id, rect })
  }
  return slots
}

function activate(start: PendingDrag, x: number, y: number) {
  const slots = measureSlots(start.ids, start.renderer)
  const fromIndex = slots.findIndex((slot) => slot.id === start.pal.id)
  if (fromIndex < 0 || slots.length < 2) return
  activeRenderer = start.renderer
  activeRenderer.clearSelection?.()
  const grab = { x: start.x - start.source.x, y: start.y - start.source.y }
  const toIndex = gridTargetIndex(slots, x, y)
  publish({
    pal: start.pal,
    ids: start.ids,
    slots,
    fromIndex,
    toIndex: toIndex >= 0 ? toIndex : fromIndex,
    source: start.source,
    grab,
    x,
    y,
  })
}

function move(event: EventPayload) {
  if (!current) return
  if (event.pressedButton != null && event.pressedButton !== 0) {
    release(false)
    return
  }
  const x = event.x ?? current.x
  const y = event.y ?? current.y
  const hit = gridTargetIndex(current.slots, x, y)
  const toIndex = hit >= 0 ? hit : current.toIndex
  publish({ ...current, x, y, toIndex })
}

function release(commit: boolean) {
  const drag = current
  pending = null
  activeRenderer = null
  if (!drag) return
  suppressedClick = { id: drag.pal.id, until: performance.now() + 250 }
  publish(null)
  if (commit && drag.toIndex !== drag.fromIndex) {
    commitMovePal(drag.ids, drag.pal.id, drag.toIndex)
  }
}

export function trackPalDrag(event: EventPayload, leaving = false) {
  if (current) {
    move(event)
    return
  }
  if (!pending) return
  if (event.pressedButton != null && event.pressedButton !== 0) {
    pending = null
    return
  }
  const x = event.x ?? pending.x
  const y = event.y ?? pending.y
  if (!leaving && Math.hypot(x - pending.x, y - pending.y) < THRESHOLD) return
  const start = pending
  pending = null
  activate(start, x, y)
}

export function usePalDragState(): { draggingId: string | null; targetId: string | null } {
  const drag = useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    () => current,
  )
  if (!drag) return { draggingId: null, targetId: null }
  const targetId = drag.toIndex !== drag.fromIndex ? drag.slots[drag.toIndex]?.id ?? null : null
  return { draggingId: drag.pal.id, targetId }
}

/** Mounted once inside `PalsLayer`: captures pointer while dragging a Pal card and draws the lifted ghost. */
export function PalDragLayer() {
  const t = useTheme()
  const g = useGlass()
  const dark = t.variant === 'dark'
  const drag = useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    () => current,
  )

  useEffect(
    () =>
      addWindowKeyHandler((e) => {
        if (current && e.key === 'escape') {
          release(false)
          return true
        }
      }),
    [],
  )

  if (!drag) return null
  const left = drag.x - drag.grab.x
  const top = drag.y - drag.grab.y

  return (
    <div
      testId="pal-drag-layer"
      onMouseMove={move}
      onMouseUp={() => release(true)}
      onMouseLeave={(event) => {
        if (leftCapture(event, activeRenderer)) release(false)
      }}
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        width: '100%',
        height: '100%',
        pointerEvents: 'auto',
        cursor: 'grabbing',
      }}
    >
      <PalDragGhostCard pal={drag.pal} left={left} top={top} width={drag.source.width} height={drag.source.height} dark={dark} glassOn={g.on} />
    </div>
  )
}

function PalDragGhostCard({
  pal,
  left,
  top,
  width,
  height,
  dark,
  glassOn,
}: {
  pal: Pal
  left: number
  top: number
  width: number
  height: number
  dark: boolean
  glassOn: boolean
}) {
  const t = useTheme()
  const g = useGlass()
  const mark = usePalMark(pal)
  const ring = mark === 'none' ? 'idle' : mark
  const name = pal.profile.name || 'Untitled Pal'
  return (
    <div
      testId="pal-drag-ghost"
      style={{
        position: 'absolute',
        left,
        top,
        width,
        height,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        paddingLeft: 4,
        paddingRight: 4,
        paddingTop: 6,
        paddingBottom: 5,
        borderRadius: 11,
        borderWidth: 1,
        borderColor: withAlpha(t.link, dark ? 0.65 : 0.55),
        backgroundColor: glassOn ? g.denseFloat : t.popover,
        boxShadow: {
          offsetX: 0,
          offsetY: 10,
          blurRadius: 24,
          spreadRadius: 0,
          color: dark ? 'rgba(0, 0, 0, 0.52)' : 'rgba(0, 0, 0, 0.18)',
        },
        pointerEvents: 'none',
      }}
    >
      <PalAvatar pal={pal} size={28} ring={ring} />
      <Label
        color={t.text}
        size={11}
        lineHeight={14}
        weight={600}
        truncate
        style={{ maxWidth: '100%', textAlign: 'center', pointerEvents: 'none' }}
      >
        {name}
      </Label>
    </div>
  )
}
