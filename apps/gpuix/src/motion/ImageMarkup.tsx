// Marking up the previewed image (#1662, first slice): a quiet toolbar under
// the preview bar (pen, rectangle, ellipse, arrow, ink, width, undo, redo,
// hide, copy region) and the layer that takes the drag over the picture.
// Marks live in image coordinates (`imageMarkup.ts`), so zoom and pan keep
// working and a copy burns them in at full resolution. The original file is
// never modified.
import { useState } from 'react'
import { glyph, Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { Tip } from '../nav/overlay.tsx'
import { imageBytes } from '../platform/ImageActions.tsx'
import { copyImage, sniffImage } from '../platform/files.ts'
import { toast } from '../shell/toasts.tsx'
import { Label, useTheme } from '../ui.tsx'
import { useGpuixRequired } from '@gpuix/react'
import {
  burnScale, compositeSvg, extendStroke, MARK_COLORS, MARK_WIDTHS, markedRegion,
  markLayerSvg, pointInImage, type CropFrame, type Mark, type MarkKind,
} from './imageMarkup.ts'
import { useZoomSnapshot } from './ZoomSurface.tsx'
import type { ZoomController } from './zoomController.ts'

type Size = { width: number; height: number }
type Rect = { x: number; y: number; width: number; height: number }
interface PointerEvent { x?: number; y?: number; scale?: number; button?: number; pressedButton?: number; deltaX?: number; deltaY?: number; precise?: boolean; modifiers?: { cmd?: boolean; ctrl?: boolean } }

/** The picture with its marks burned in as PNG bytes, full resolution (capped
 *  for very large images). Only the marked region when `crop` is given. */
export async function burnedImage(src: string, size: Size, marks: Mark[], crop?: CropFrame): Promise<Uint8Array> {
  const bytes = await imageBytes(src)
  const media = sniffImage(bytes)
  if (!media) throw Error('This image type cannot be marked up.')
  const dataUri = `data:${media};base64,${Buffer.from(bytes).toString('base64')}`
  const frame = crop ?? { x: 0, y: 0, width: size.width, height: size.height }
  // Loaded on use: the rasterizer's module reaches back into the transcript,
  // which reaches this preview; a static import would close that circle.
  const { rasterizeSvg } = await import('../transcript/shareImage.ts')
  return rasterizeSvg(compositeSvg(dataUri, size, marks, crop), frame.width, frame.height, 'rgba(0, 0, 0, 0)', burnScale(frame.width, frame.height))
}

/** Tool glyphs: the shape each tool draws, so no two read alike at 14px. */
const toolGlyph = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`
const TOOLS: { kind: MarkKind; label: string; icon: string }[] = [
  { kind: 'pen', label: 'Pen', icon: toolGlyph('<path d="M3 16c3-9 5 3 8-5 2-5 4-4 6 0 1.5 3 2.5 3 4 1"/>') },
  { kind: 'rect', label: 'Rectangle', icon: toolGlyph('<rect x="3.5" y="6" width="17" height="12" rx="2"/>') },
  { kind: 'ellipse', label: 'Ellipse', icon: toolGlyph('<ellipse cx="12" cy="12" rx="9" ry="6.5"/>') },
  { kind: 'arrow', label: 'Arrow', icon: toolGlyph('<path d="M5 19L19 5M10.5 5H19v8.5"/>') },
]
const UNDO = glyph('arrow-turn-backward')
const REDO = glyph('arrow-turn-forward')
const EYE = glyph('eye')
const EYE_OFF = glyph('eye-off')

function ToolButton({ label, testId, selected = false, disabled = false, onClick, children }: {
  label: string; testId: string; selected?: boolean; disabled?: boolean; onClick: () => void; children: React.ReactNode
}) {
  const t = useTheme()
  return <Tip label={label} side="bottom" size={28}>
    <div testId={testId} role="button" aria-label={label} aria-pressed={selected || undefined} aria-disabled={disabled || undefined} tabIndex={disabled ? -1 : 0}
      onClick={() => { if (!disabled) onClick() }}
      onKeyDown={(e: { key?: string }) => { if (!disabled && (e.key === 'enter' || e.key === 'space')) onClick() }}
      style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, borderRadius: 8, flexShrink: 0,
        cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.4 : 1,
        backgroundColor: selected ? t.buttonTertiaryHover : undefined,
        hover: disabled ? {} : { backgroundColor: t.buttonTertiaryHover },
      }}>{children}</div>
  </Tip>
}

const Divider = () => {
  const t = useTheme()
  return <div style={{ width: 1, height: 18, backgroundColor: t.borderLight, flexShrink: 0, marginLeft: 2, marginRight: 2 }} />
}

export interface MarkupToolbarProps {
  src: string
  size: Size
  marks: Mark[]
  tool: MarkKind
  color: string
  width: number
  hidden: boolean
  canUndo: boolean
  canRedo: boolean
  onTool: (tool: MarkKind) => void
  onColor: (color: string) => void
  onWidth: (width: number) => void
  onUndo: () => void
  onRedo: () => void
  onHidden: (hidden: boolean) => void
  onDone: () => void
}

/** The marking toolbar: one pill under the preview bar, only while marking. */
export function MarkupToolbar(props: MarkupToolbarProps) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const [copying, setCopying] = useState(false)
  const copyRegion = async () => {
    const crop = markedRegion(props.marks, props.size)
    if (!crop || copying) return
    setCopying(true)
    try {
      copyImage(renderer, await burnedImage(props.src, props.size, props.marks, crop))
      toast('Marked region copied', { description: `Crop at x ${crop.x}, y ${crop.y} in the full image. Paste it into the composer to send it.` })
    } catch {
      toast.error('Unable to copy the marked region', { description: 'Copy the marked image instead, or check clipboard permissions.' })
    } finally { setCopying(false) }
  }
  return <div testId="image-markup-tools" style={{
    display: 'flex', alignItems: 'center', gap: 4, padding: 6, borderRadius: 14,
    borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.popover,
  }}>
    {TOOLS.map(({ kind, label, icon }) => <ToolButton key={kind} label={label} testId={`image-markup-${kind}`}
      selected={props.tool === kind} onClick={() => props.onTool(kind)}>
      <Icon source={icon} size={15} color={props.tool === kind ? t.text : t.iconSecondary} />
    </ToolButton>)}
    <Divider />
    {MARK_COLORS.map(color => <ToolButton key={color} label={`Ink ${color}`} testId={`image-markup-ink-${color.slice(1)}`}
      selected={props.color === color} onClick={() => props.onColor(color)}>
      <div style={{ width: 15, height: 15, borderRadius: 8, backgroundColor: color, borderWidth: props.color === color ? 2 : 1, borderColor: props.color === color ? t.text : t.borderLight }} />
    </ToolButton>)}
    <Divider />
    {MARK_WIDTHS.map((width, i) => <ToolButton key={width} label={['Thin', 'Medium', 'Thick'][i]!} testId={`image-markup-width-${i}`}
      selected={props.width === width} onClick={() => props.onWidth(width)}>
      <div style={{ width: [4, 7, 10][i], height: [4, 7, 10][i], borderRadius: 5, backgroundColor: props.width === width ? t.text : t.iconSecondary }} />
    </ToolButton>)}
    <Divider />
    <ToolButton label="Undo mark" testId="image-markup-undo" disabled={!props.canUndo} onClick={props.onUndo}>
      <Icon source={UNDO} size={14} color={t.iconSecondary} />
    </ToolButton>
    <ToolButton label="Redo mark" testId="image-markup-redo" disabled={!props.canRedo} onClick={props.onRedo}>
      <Icon source={REDO} size={14} color={t.iconSecondary} />
    </ToolButton>
    <ToolButton label={props.hidden ? 'Show marks' : 'Hide marks'} testId="image-markup-hide" selected={props.hidden}
      onClick={() => props.onHidden(!props.hidden)}>
      <Icon source={props.hidden ? EYE_OFF : EYE} size={14} color={t.iconSecondary} />
    </ToolButton>
    {props.marks.length > 0 && <Button variant="ghost" size="sm" testId="image-markup-copy-region" busy={copying}
      onClick={() => void copyRegion()}>Copy region</Button>}
    <Button variant="ghost" size="sm" testId="image-markup-done" onClick={props.onDone}>Done</Button>
  </div>
}

export interface MarkupOverlayProps {
  controller: ZoomController
  /** The zoom room in window coordinates; the picture's box sits inside it. */
  area: Rect
  size: Size
  marks: Mark[]
  marking: boolean
  hidden: boolean
  tool: MarkKind
  color: string
  width: number
  onAdd: (mark: Mark) => void
}

/**
 * The marks over the picture, following its zoomed box. While marking, this
 * layer takes the drag (wheel and pinch still zoom, scroll still pans);
 * otherwise it lets every pointer through, so the preview behaves as before.
 */
export function MarkupOverlay({ controller, area, size, marks, marking, hidden, tool, color, width, onAdd }: MarkupOverlayProps) {
  const snap = useZoomSnapshot(controller)
  const [draft, setDraft] = useState<Mark | null>(null)
  if (!snap.enabled) return null
  const box = snap.box
  const shown = hidden ? [] : draft ? [...marks, draft] : marks
  if (!marking && !shown.length) return null
  const at = (e: PointerEvent) => e.x !== undefined && e.y !== undefined
    ? pointInImage({ x: e.x, y: e.y }, { x: area.x + box.x, y: area.y + box.y, width: box.width, height: box.height })
    : null
  const inside = (e: PointerEvent) => e.x !== undefined && e.y !== undefined
    && e.x >= area.x + box.x && e.x <= area.x + box.x + box.width
    && e.y >= area.y + box.y && e.y <= area.y + box.y + box.height
  const finish = () => { if (draft) { onAdd(draft); setDraft(null) } }
  return <div testId="image-markup-overlay"
    onScroll={marking ? (e: PointerEvent) => {
      if (e.x !== undefined && e.y !== undefined) controller.wheel({ x: e.x, y: e.y, deltaX: e.deltaX ?? 0, deltaY: e.deltaY ?? 0, precise: e.precise !== false, modifiers: e.modifiers })
    } : undefined}
    onPinch={marking ? (e: PointerEvent) => { if (e.x !== undefined && e.y !== undefined && e.scale !== undefined) controller.pinch(e.scale, e.x, e.y) } : undefined}
    onMouseDown={marking ? (e: PointerEvent) => {
      if (e.button !== 0 || !inside(e)) return
      const point = at(e)
      if (point) setDraft({ kind: tool, points: tool === 'pen' ? [point] : [point, point], color, width })
    } : undefined}
    onMouseMove={marking ? (e: PointerEvent) => {
      if (!draft) return
      if (e.pressedButton !== 0) return finish()
      const point = at(e)
      if (!point) return
      setDraft(draft.kind === 'pen'
        ? { ...draft, points: extendStroke(draft.points, point) }
        : { ...draft, points: [draft.points[0]!, point] })
    } : undefined}
    onMouseUp={marking ? finish : undefined}
    onMouseLeave={marking ? finish : undefined}
    style={{
      position: 'absolute', left: area.x, top: area.y, width: area.width, height: area.height,
      overflow: 'hidden', pointerEvents: marking ? 'auto' : 'none', cursor: marking ? 'crosshair' : 'default',
    }}>
    {shown.flatMap((mark, i) => [
      <svg key={`${i}-halo`} source={markLayerSvg(mark, size, '#ffffff', 1.9)}
        style={{ position: 'absolute', left: box.x, top: box.y, width: box.width, height: box.height, color: '#ffffff', pointerEvents: 'none' }} />,
      <svg key={`${i}-ink`} source={markLayerSvg(mark, size, mark.color)}
        style={{ position: 'absolute', left: box.x, top: box.y, width: box.width, height: box.height, color: mark.color, pointerEvents: 'none' }} />,
    ])}
    {marking && !marks.length && !draft && <div style={{ position: 'absolute', left: 0, right: 0, bottom: 16, display: 'flex', justifyContent: 'center', pointerEvents: 'none' }}>
      <div style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5, borderRadius: 999, backgroundColor: 'rgba(0, 0, 0, 0.55)' }}>
        <Label color="#ffffff" size={12}>Drag on the image to mark it</Label>
      </div>
    </div>}
  </div>
}
