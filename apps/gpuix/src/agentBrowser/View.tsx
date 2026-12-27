// The page an agent has open, as a picture that follows it: in the corner of the chat while the agent works, and in the
// dock where the user can take control. Pictures go straight to the native image, never through React.
import { useGpuix, type EventPayload, type ImgInstance, type PublicInstance } from '@gpuix/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { BrowserInput, BrowserView } from '../../../../packages/koko-client/src/types.ts'
import { pageBox, pictureEdge, placeOnPage, type Box } from '../../../../packages/koko-client/src/browserLive.ts'
import { useElementBounds } from '../native/layout-hooks.ts'
import { readClipboardText } from '../platform/os.ts'
import { noteTerminalFocus } from '../terminal/focus.ts'
import { Ripple } from '../live/ComputerLiveView.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { REDUCED_MOTION, useTheme } from '../ui.tsx'
import { browserHands, onBrowserPicture, useFollowBrowser } from './store.ts'
import { browserKey } from './keys.ts'

const BUTTONS = ['left', 'middle', 'right'] as const
/** One wheel notch in pixels, for mice that report lines. */
const LINE = 40

export interface BrowserPageProps {
  threadId: string
  machineId?: string
  view: BrowserView
  /** The box to fit the page in, in window points. */
  width: number
  height: number
  /** Follow the pictures: false leaves the last one. */
  live: boolean
  /** The user's mouse and keys go to the page. */
  driving?: boolean
  radius?: number
  testId: string
}

/** The page at its own shape, whole, from the top as a browser shows it. */
export function BrowserPage({ threadId, machineId, view, width, height, live, driving = false, radius = 0, testId }: BrowserPageProps) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const page = pageBox({ x: 0, y: 0, width, height }, view)
  // Twice the points: sharp text on dense displays, and the daemon never sends more than the page has.
  useFollowBrowser(threadId, machineId, live, pictureEdge(Math.max(page.width, page.height) * 2))
  const image = useCallback((node: ImgInstance | null) => {
    if (!node) return
    return onBrowserPicture(threadId, machineId, picture => {
      // A picture that arrived broken leaves the last one: the next is moments away.
      try { renderer?.setImage?.(node.id, Buffer.from(picture.data, 'base64')) } catch {}
    })
  }, [renderer, threadId, machineId])
  const surface = useRef<PublicInstance | null>(null)
  const place = (event: EventPayload): { x: number; y: number } | null => {
    const bounds = surface.current && renderer?.getElementBounds?.(surface.current.id)
    return bounds && event.x !== undefined && event.y !== undefined ? placeOnPage(bounds as Box, event.x, event.y) : null
  }
  const send = (event: BrowserInput) => browserHands(threadId, machineId).push(event)
  // Where the held button was last, for a release outside the page.
  const held = useRef<{ x: number; y: number } | null>(null)
  const focus = useRef(false)
  const setFocus = (on: boolean) => { if (focus.current !== on) { focus.current = on; noteTerminalFocus(on) } }
  useEffect(() => () => setFocus(false), [])
  // Taking control puts the keyboard on the page.
  useEffect(() => { if (driving && surface.current) renderer?.focusElement?.(surface.current.id) }, [driving])
  const input = driving ? {
    tabIndex: 0,
    onFocus: () => setFocus(true),
    onBlur: () => setFocus(false),
    onMouseDown: (event: EventPayload) => {
      const at = place(event)
      if (surface.current) renderer?.focusElement?.(surface.current.id)
      if (!at) return
      held.current = at
      send({ type: 'pointer', phase: 'down', ...at, button: BUTTONS[event.button ?? 0] ?? 'left', count: event.clickCount ?? 1 })
    },
    onMouseMove: (event: EventPayload) => {
      const at = place(event)
      if (at && held.current) held.current = at
      if (at) send({ type: 'pointer', phase: 'move', ...at, button: BUTTONS[event.pressedButton ?? 0] ?? 'left' })
    },
    onMouseUp: (event: EventPayload) => {
      const at = place(event) ?? held.current
      if (!held.current || !at) return
      held.current = null
      send({ type: 'pointer', phase: 'up', ...at, button: BUTTONS[event.button ?? 0] ?? 'left', count: event.clickCount ?? 1 })
    },
    onScroll: (event: EventPayload) => {
      const at = place(event)
      const step = event.precise === false ? LINE : view.width / Math.max(1, page.width)
      // The window reports how far the content moves, the page how far to scroll.
      if (at) send({ type: 'wheel', ...at, dx: -(event.deltaX ?? 0) * step, dy: -(event.deltaY ?? 0) * step })
    },
    onKeyDown: (event: EventPayload & { preventDefault?: () => void; stopPropagation?: () => void }) => {
      const key = browserKey(event)
      if (!key) return
      event.preventDefault?.()
      event.stopPropagation?.()
      if (key === 'paste') void readClipboardText().then(text => { if (text) send({ type: 'text', text }) }, () => {})
      else send(key)
    },
  } : {}
  return <div testId={testId} style={{ position: 'absolute', left: page.x, top: 0, width: page.width, height: page.height }}>
    <div ref={surface} testId={`${testId}-surface`} role={driving ? 'application' : 'img'} aria-label={pageLabel(view)} {...input}
      style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, borderRadius: radius, overflow: 'hidden', backgroundColor: '#ffffff', ...(driving ? { focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring') } } : { pointerEvents: 'none' as const }) }}>
      <img ref={image} alt="" objectFit="contain" style={{ width: page.width, height: page.height, borderRadius: radius, pointerEvents: 'none' }} />
    </div>
    {!driving && view.point && <Pointer key={`${view.point[0]},${view.point[1]},${view.action ?? ''}`} x={clamp(view.point[0]) * page.width} y={clamp(view.point[1]) * page.height} />}
  </div>
}

const clamp = (value: number) => Math.max(0, Math.min(1, value))
export const activeTab = (view: BrowserView) => view.tabs.find(tab => tab.id === view.active)
const pageLabel = (view: BrowserView) => { const tab = activeTab(view); return tab ? `The agent's browser: ${tab.title || tab.url || 'empty page'}` : "The agent's browser" }

/** Where the agent's last step acted: the live view's dot, with one ring out from it as it lands. */
function Pointer({ x, y }: { x: number; y: number }) {
  const [ring, setRing] = useState(PATCHED_NATIVE && !REDUCED_MOTION)
  return <>
    <div style={{ position: 'absolute', left: x - 7, top: y - 7, width: 14, height: 14, borderRadius: 7, borderWidth: 2, borderColor: '#ffffff', backgroundColor: 'rgba(40,110,245,0.6)', pointerEvents: 'none' }} />
    {ring && <Ripple x={x} y={y} onDone={() => setRing(false)} />}
  </>
}

/** The size a mounted box has, in points; null until it is laid out. */
export function useBoxSize(testId: string): { width: number; height: number } | null {
  const rect = useElementBounds(testId)?.rect
  return rect && rect.width > 0 && rect.height > 0 ? { width: rect.width, height: rect.height } : null
}
