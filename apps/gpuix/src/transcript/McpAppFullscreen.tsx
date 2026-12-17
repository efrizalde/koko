// An MCP App full screen, as T3 Code's `McpAppFrame.tsx` draws it: the whole window edge to edge on the page fill, the title
// bar's height kept clear for the window's own buttons (T3's `useNativeTitlebarHeight`), then a 40 px header with a bottom
// border, the server's name and an Exit full screen button, and the app in the rest. No motion in or out, like T3's popover.
// The page keeps the keyboard it had (T3 doesn't move focus into the popover); a press on the view's own chrome focuses the
// view (and counts as input outside the app, as the popover's chrome does for T3's page listeners), so Escape there returns the app inline (T3's light dismiss), as does focus moving to anything outside it (T3's
// `onBlur`). Focus going to the page itself, or out of the window, keeps it full screen.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { ArrowShrink02Icon } from '@hugeicons/core-free-icons'
import { PopupLayer } from '../composer/Menu.tsx'
import { glyph } from '../icons.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { watchFocusMoves } from '../native/focusHandback.ts'
import { observeElementBounds } from '../native/layout.ts'
import { useNativeWindowSize } from '../native/layout-hooks.ts'
import { TITLEBAR } from '../nav/TitleBar.tsx'
import { useWindowControlsStrip, WindowControls } from '../nav/WindowControls.tsx'
import { markUserInput } from '../platform/userInput.ts'
import { noteFullscreenLayer } from '../shell/fullscreenLayer.ts'
import { Label, useTheme } from '../ui.tsx'

const EXIT = glyph(ArrowShrink02Icon)
/** T3's header: `h-10 px-3 border-b`. */
const HEADER = 40

/** Whether focus moved somewhere that returns the app inline: to an element of the window outside the full-screen view
 *  (the view and its exit button). None (the page has the keyboard, or another window does) keeps it. */
export function focusLeft(focused: number | null | undefined, inside: readonly (number | undefined)[]): boolean {
  return focused != null && !inside.includes(focused)
}

type Props = {
  server: string
  onExit: () => void
  /** The app's box in window pixels, for its `containerDimensions`. */
  onSize: (size: { width: number; height: number }) => void
  children: (height: number) => ReactNode
}

export function McpAppFullscreen(props: Props) {
  const size = useNativeWindowSize()
  const strip = useWindowControlsStrip()
  return <FullscreenView {...props} size={size} strip={strip ? TITLEBAR : 0}
    controls={strip ? <><WindowControls side="left" /><WindowControls side="right" /></> : null} />
}

/** The view itself, given the window's size and the title-bar strip it keeps clear (with the window's buttons in it). */
export function FullscreenView({ server, onExit, onSize, children, size, strip, controls }: Props & {
  size: { width: number; height: number }
  strip: number
  controls: ReactNode
}) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const layer = useRef<PublicInstance | null>(null), exit = useRef<PublicInstance | null>(null)
  const [box, setBox] = useState<PublicInstance | null>(null)
  const [height, setHeight] = useState(Math.max(0, size.height - strip - HEADER))
  const leave = useRef(onExit)
  leave.current = onExit
  useEffect(() => {
    noteFullscreenLayer(true)
    return () => noteFullscreenLayer(false)
  }, [])
  useEffect(() => box && renderer ? observeElementBounds(renderer, box.id, e => {
    const r = e.rect
    if (!r) return
    setHeight(h => Math.abs(h - r.height) < 0.5 ? h : r.height)
    onSize({ width: Math.round(r.width), height: Math.round(r.height) })
  }) : undefined, [renderer, box])
  // Where focus went, once the move (and the blur and focus events that follow it) have all arrived.
  const blurred = () => setTimeout(() => {
    if (layer.current && focusLeft(renderer?.getFocusedElementId?.(), [layer.current.id, exit.current?.id])) leave.current()
  })
  useEffect(() => watchFocusMoves(blurred), [renderer])
  return <PopupLayer ref={layer as never} still material="none" position={{ x: 0, y: 0 }} priority={4} testId="mcp-app-fullscreen" tabIndex={0}
    onMouseDown={() => { markUserInput(); if (layer.current && renderer?.getFocusedElementId?.() !== exit.current?.id) renderer?.focusElement?.(layer.current.id) }}
    onKeyDown={(e: { key?: string }) => { if (e.key === 'escape') leave.current() }} onBlur={blurred}
    style={{ display: 'flex', flexDirection: 'column', width: size.width, height: size.height, paddingTop: strip, backgroundColor: t.surface }}>
    {strip > 0 && <div windowDrag style={{ position: 'absolute', left: 0, top: 0, right: 0, height: strip }}>{controls}</div>}
    <div testId="mcp-app-fullscreen-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: HEADER, flexShrink: 0, paddingLeft: 12, paddingRight: 12, borderBottomWidth: 1, borderColor: t.border }}>
      <Label color={t.text} size={14} lineHeight={20} truncate style={{ flexShrink: 1, minWidth: 0 }}>{server}</Label>
      <IconButton ref={exit} testId="mcp-app-fullscreen-exit" icon={EXIT} motion="exitFullscreen" label="Exit full screen" onClick={() => leave.current()} onBlur={blurred} />
    </div>
    <div ref={setBox as never} testId="mcp-app-fullscreen-page" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, position: 'relative' }}>
      {children(height)}
    </div>
  </PopupLayer>
}
