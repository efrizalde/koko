// The zoomable image, shared by the lightbox (`ImageMorph.tsx`) and the image tab (`tabs/Body.tsx`).
//
// One image node is laid out once, at fit, and everything after that is a `paintTransform` on it (scale + translate about its
// top-left): a wheel event or a drag re-renders only this surface and the HUD, never lays anything out, and never touches the
// rest of the window. Input is `onScroll` (two-finger scroll pans, ⌘-scroll zooms about the pointer), `onPinch` (a trackpad
// pinch zooms about its centre: macOS magnify and Linux pinch gestures; Windows precision touchpads send Ctrl+scroll), a
// primary-button drag (pans), a double click (fit ↔ 100% at that point) and ⌘+ ⌘− ⌘0 (`ZoomController.key`, wired by the
// owner of the focus). A plain mouse wheel never zooms.
// The source is always the full image (the preview never swaps in a downscaled copy), so zooming shows its own pixels.
// Diagram zoom ranges from 50�300% of fit and its percentage resets to fit.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import type { PaintTransformProps } from '@gpuix/native/host'
import { Button } from '../kit/Button.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { onFrame } from '../native/frame.ts'
import { observeElementBounds } from '../native/layout.ts'
import { observePrimaryModifier } from '../native/primaryModifier.ts'
import { imageSize } from '../transcript/images.tsx'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { useNativeWindowSize } from '../native/layout-hooks.ts'
import { EASE } from './kit.tsx'
import { ZoomController, type ZoomConfig, type ZoomSnapshot } from './zoomController.ts'

const bezier = (e: readonly number[]) => [...e] as [number, number, number, number]

/** Keep the window origin current through transcript scrolling and pane moves without
 * synchronous native bounds queries on the input path. */
export function useZoomOrigin(enabled = true) {
  const renderer = useGpuixRequired()
  const node = useRef<PublicInstance | null>(null)
  const origin = useRef({ x: 0, y: 0 })
  useEffect(() => {
    if (!enabled || !node.current) return
    return observeElementBounds(renderer, node.current.id, ({ rect }) => {
      if (rect) origin.current = rect
    })
  }, [renderer, enabled])
  return { node, origin: () => origin.current }
}

/** One controller for as long as the owner lives; configured on every render. */
export function useZoomController(config: ZoomConfig): ZoomController {
  const ref = useRef<ZoomController | null>(null)
  ref.current ??= new ZoomController()
  ref.current.configure(config)
  return ref.current
}

/** The controller's state, for the components that paint it (the surface, the HUD). */
export function useZoomSnapshot(controller: ZoomController): ZoomSnapshot {
  return useSyncExternalStore(controller.subscribe, controller.snapshot)
}

interface PointerEvent { x?: number; y?: number; scale?: number; button?: number; clickCount?: number; pressedButton?: number; deltaX?: number; deltaY?: number; precise?: boolean; modifiers?: { cmd?: boolean; ctrl?: boolean } }

/**
 * The viewport: fills its parent (which gives it its size and clips it) and holds the stage. `onBackdrop` runs for a click on
 * the empty space around a small image, so a lightbox still closes when it is clicked outside the picture.
 */
export function ZoomSurface({ controller, src, label, radius, outline, onBackdrop, testId = 'zoom-surface', inline = false }: { controller: ZoomController; src: string; label: string; radius: number; outline: string; onBackdrop?: () => void; testId?: string; inline?: boolean }) {
  const snap = useZoomSnapshot(controller)
  // Native scrolling happens before JS sees the wheel. Block the list's hit
  // target only while the zoom shortcut is held over an inline diagram.
  const [hovered, setHovered] = useState(false)
  const [modifier, setModifier] = useState(false)
  useEffect(() => {
    if (inline && hovered) return observePrimaryModifier(setModifier) ?? undefined
  }, [inline, hovered])
  const view = snap.limits
  if (!snap.enabled || !view) {
    // The image's size is unknown (a format the header reader does not know): it is shown fitted and does not zoom.
    return <div testId={testId} style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, display: 'flex' }}>
      <img src={src} alt={label} objectFit="contain" style={{ width: '100%', height: '100%', borderRadius: radius, borderWidth: 1, borderColor: outline }} />
    </div>
  }
  const { stage } = snap
  const box = PATCHED_NATIVE ? stage : snap.box
  const transition = { duration: snap.duration, ease: bezier(EASE.out) }
  const paint: PaintTransformProps | undefined = PATCHED_NATIVE
    ? { initial: false, animate: snap.transform, transition, origin: [0, 0], retain: true }
    : undefined
  return <div testId={testId}
    onScroll={(e: PointerEvent) => {
      if (inline && !e.modifiers?.cmd && !e.modifiers?.ctrl) return
      if (e.x !== undefined && e.y !== undefined) controller.wheel({ x: e.x, y: e.y, deltaX: e.deltaX ?? 0, deltaY: e.deltaY ?? 0, precise: e.precise !== false, modifiers: e.modifiers })
    }}
    onPinch={(e: PointerEvent) => { if (e.x !== undefined && e.y !== undefined && e.scale !== undefined) controller.pinch(e.scale, e.x, e.y) }}
    onMouseDown={(e: PointerEvent) => { if (e.button === 0 && e.x !== undefined && e.y !== undefined) controller.pointerDown(e.x, e.y) }}
    onMouseMove={(e: PointerEvent) => { if (e.x !== undefined && e.y !== undefined) controller.pointerMove(e.x, e.y, e.pressedButton === 0) }}
    onMouseUp={() => controller.pointerUp()}
    onMouseEnter={inline ? () => setHovered(true) : undefined}
    onMouseLeave={() => { controller.pointerUp(); if (inline) { setHovered(false); setModifier(false) } }}
    onClick={(e: PointerEvent) => {
      if (e.x === undefined || e.y === undefined) return
      if (controller.click(e.x, e.y, e.clickCount ?? 1) === 'outside') onBackdrop?.()
    }}
    style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, overflow: 'hidden', pointerEvents: modifier ? 'auto' : undefined, cursor: snap.dragging ? 'grabbing' : snap.pannable ? 'grab' : 'default' }}>
    <div testId={`${testId}-stage`} paintTransform={paint}
      style={{ position: 'absolute', left: box.x, top: box.y, width: box.width, height: box.height }}>
      <img src={src} alt={label} objectFit="contain" style={{ width: box.width, height: box.height, borderRadius: radius, borderWidth: 1, borderColor: outline, pointerEvents: 'none' }} />
    </div>
  </div>
}

/** The zoom readout and the fit / 100% toggle (`Segmented`: neither is selected while the zoom is somewhere between). */
export function ZoomHud({ controller, compact = false, resetOnPercent = false, testId = 'zoom-hud' }: { controller: ZoomController; compact?: boolean; /** The percentage itself is the reset-to-fit control, so no Fit/100% toggle repeats it. */ resetOnPercent?: boolean; testId?: string }) {
  const t = useTheme()
  // Panning changes the transform but none of the readout or toggle values.
  useSyncExternalStore(controller.subscribe, () => {
    const s = controller.snapshot()
    return s.enabled ? `${s.percent}|${s.fitted}|${s.actual}` : ''
  })
  const snap = controller.snapshot()
  if (!snap.enabled) return null
  const value = snap.fitted ? 'fit' : snap.actual ? 'actual' : ''
  return <div testId={testId} style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
    {resetOnPercent
      ? <Button variant="ghost" size="sm" testId={`${testId}-percent`} label={`Reset zoom to fit (currently ${snap.percent}%)`} onClick={() => controller.fit()} style={{ minWidth: 48, paddingLeft: 6, paddingRight: 6 }}>{`${snap.percent}%`}</Button>
      : <div style={{ display: 'flex', minWidth: 36, justifyContent: 'flex-end' }}>
        <div testId={`${testId}-percent`}><Label color={t.textSecondary} size={12}>{`${snap.percent}%`}</Label></div>
      </div>}
    {!compact && !resetOnPercent && <Segmented size="sm" aria-label="Zoom" testId={`${testId}-toggle`} value={value}
      options={[{ value: 'fit', label: 'Fit' }, { value: 'actual', label: '100%' }]}
      onChange={next => { if (next === 'fit') controller.fit(); else controller.zoomTo(controller.snapshot().limits!.actual, undefined, true) }} />}
  </div>
}

/** The image tab's margin around the fitted picture. */
const TAB_PAD = 24

/**
 * An image filling a pane (the image tab): the surface, the HUD floating at its top right, and ⌘+ ⌘− ⌘0 through `keys` (the
 * document host registers the handler it calls for keys while the tab has focus).
 */
export function ZoomPane({ src, label, keys, size: known, testId = 'image-tab', controller: owned, toolbar, vector = false }: {
  src: string
  label: string
  keys?: { current: ((event: { key?: string; modifiers?: { cmd?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean } }) => boolean) | null } | null
  /** The picture's size when the owner already knows it (a rendered diagram's SVG, whose header `imageSize` cannot read). */
  size?: { width: number; height: number } | null
  testId?: string
  /** A controller the owner keeps, so the zoom survives the pane moving (a diagram tab going full screen and back). */
  controller?: ZoomController
  /** Extra grouped controls after the HUD in its pill (the diagram tab's source, copy and full-screen actions). */
  toolbar?: (controller: ZoomController) => ReactNode
  /** A rendered diagram: 50–300% of fit, percentage resets to fit. */
  vector?: boolean
}) {
  const t = useTheme()
  const { node, origin } = useZoomOrigin()
  const [box, setBox] = useState({ width: 0, height: 0 })
  // The header is read once per source (a local file is a disk read; a large data URI is not cached by `imageSize`).
  const read = useMemo(() => known === undefined ? imageSize(src) : null, [src, known])
  const size = known === undefined ? read : known
  const scaleFactor = useNativeWindowSize().scaleFactor
  const fitRange = vector ? { min: 0.5, max: 3 } : undefined
  const config = { image: size, viewport: box, fitRange, scaleFactor, pad: TAB_PAD, reduced: REDUCED_MOTION, origin, scheduleFrame: onFrame }
  const own = useZoomController(config)
  const controller = owned ?? own
  owned?.configure(config)
  useEffect(() => {
    if (!keys) return
    keys.current = event => controller.key(event)
    return () => { keys.current = null }
  }, [keys, controller])
  const outline = t.variant === 'dark' ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.1)'
  return <div ref={node} testId={`${testId}-pane`} onLayout={e => { if (e.width !== undefined && e.height !== undefined) setBox(old => old.width === e.width && old.height === e.height ? old : { width: e.width!, height: e.height! }) }}
    style={{ display: 'flex', flexGrow: 1, minHeight: 0, minWidth: 0, position: 'relative', overflow: 'hidden' }}>
    {box.width > 0 && <ZoomSurface controller={controller} src={src} label={label} radius={8} outline={outline} testId={`${testId}-zoom`} />}
    <div style={{ position: 'absolute', top: 12, right: 12, display: 'flex', alignItems: 'center', padding: 4, paddingLeft: 10, borderRadius: 12, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.popover }}>
      <ZoomHud controller={controller} resetOnPercent={vector} testId={`${testId}-zoom-hud`} />{toolbar?.(controller)}
    </div>
  </div>
}
