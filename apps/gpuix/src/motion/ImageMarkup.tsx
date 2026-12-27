// Marking up the previewed image (#1662): a quiet toolbar under the preview
// bar (select, pen, rectangle, ellipse, arrow, number, text, ink, width,
// undo, redo, hide, copy region) and the layer that takes the drag over the
// picture. Marks live in image coordinates (`imageMarkup.ts`), so zoom and
// pan keep working and a copy burns them in at full resolution. The original
// file is never modified.
import { useState } from 'react'
import { glyph, Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { Tip } from '../nav/overlay.tsx'
import { imageBytes } from '../platform/ImageActions.tsx'
import { copyImage, sniffImage } from '../platform/files.ts'
import { toast } from '../shell/toasts.tsx'
import { Label, useTheme } from '../ui.tsx'
import { useGpuixRequired } from '@gpuix/react'
import {
  adjustCrop, burnScale, compositeSvg, cropCornerAt, cropCursor, extendStroke, labelFont, labelSize, MARK_COLORS, MARK_WIDTHS, markAt, markBounds,
  markLayerSvg, moveCrop, moveMark, nextNumber, numberRadius, pointInImage,
  type CropCorner, type CropFrame, type Mark, type MarkKind, type MarkPoint,
} from './imageMarkup.ts'
import { useZoomSnapshot } from './ZoomSurface.tsx'
import type { ZoomController } from './zoomController.ts'

type Size = { width: number; height: number }
type Rect = { x: number; y: number; width: number; height: number }
interface PointerEvent { stopPropagation?: () => void; x?: number; y?: number; scale?: number; button?: number; pressedButton?: number; deltaX?: number; deltaY?: number; precise?: boolean; modifiers?: { cmd?: boolean; ctrl?: boolean } }

/** The marking tools: the marks themselves, plus select for moving and deleting. */
export type MarkupTool = MarkKind | 'select' | 'crop'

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

/** Tool glyphs: the shape each tool makes, so no two read alike at 14px. */
const toolGlyph = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`
const TOOLS: { kind: MarkupTool; label: string; icon: string }[] = [
  { kind: 'select', label: 'Select mark', icon: toolGlyph('<path d="M6 3.5L19 12l-7.2 1.2L9 20z"/>') },
  { kind: 'pen', label: 'Pen', icon: toolGlyph('<path d="M3 16c3-9 5 3 8-5 2-5 4-4 6 0 1.5 3 2.5 3 4 1"/>') },
  { kind: 'rect', label: 'Rectangle', icon: toolGlyph('<rect x="3.5" y="6" width="17" height="12" rx="2"/>') },
  { kind: 'ellipse', label: 'Ellipse', icon: toolGlyph('<ellipse cx="12" cy="12" rx="9" ry="6.5"/>') },
  { kind: 'arrow', label: 'Arrow', icon: toolGlyph('<path d="M5 19L19 5M10.5 5H19v8.5"/>') },
  { kind: 'number', label: 'Number', icon: toolGlyph('<circle cx="12" cy="12" r="8.5"/><path d="M10 9.5L12.2 8v8"/>') },
  { kind: 'text', label: 'Text', icon: toolGlyph('<path d="M5 5.5h14M12 5.5V19M9 19h6"/>') },
  { kind: 'crop', label: 'Crop frame', icon: toolGlyph('<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>') },
]
const UNDO = glyph('arrow-turn-backward')
const REDO = glyph('arrow-turn-forward')
const EYE = glyph('eye')
const EYE_OFF = glyph('eye-off')
const TRASH = glyph('delete-02')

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
  tool: MarkupTool
  color: string
  width: number
  hidden: boolean
  canUndo: boolean
  canRedo: boolean
  /** A mark is selected: the delete control shows, only then. */
  canDelete: boolean
  /** The region Copy region copies: the adjusted frame, or the auto frame. */
  crop: CropFrame | null
  /** Present when the preview has a composer to attach to (#1662): Attach region adds the region to its draft. */
  onAttach?: (image: { data: Uint8Array; mediaType: string; name: string }) => void
  onTool: (tool: MarkupTool) => void
  onColor: (color: string) => void
  onWidth: (width: number) => void
  onUndo: () => void
  onRedo: () => void
  onHidden: (hidden: boolean) => void
  onDelete: () => void
}

/** The marking toolbar: one pill under the preview bar, only while marking.
 *  No Done button: the bar's Mark up toggle already stops marking. */
export function MarkupToolbar(props: MarkupToolbarProps) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const [copying, setCopying] = useState(false)
  const [attaching, setAttaching] = useState(false)
  // The same region Copy region copies, joined to the draft as a paste would be, never sent. The crop note stays a
  // toast, as for Copy region: the person decides whether the agent needs it.
  const attachRegion = async () => {
    const crop = props.crop
    if (!crop || attaching || !props.onAttach) return
    setAttaching(true)
    try {
      const data = await burnedImage(props.src, props.size, props.marks, crop)
      props.onAttach({ data, mediaType: 'image/png', name: 'marked-region.png' })
      toast('Marked region attached', { description: `Crop at x ${crop.x}, y ${crop.y} in the full image.` })
    } catch {
      toast.error('Unable to attach the marked region', { description: 'Copy the region and paste it into the composer instead.' })
    } finally { setAttaching(false) }
  }
  const copyRegion = async () => {
    const crop = props.crop
    if (!crop || copying) return
    setCopying(true)
    try {
      copyImage(renderer, await burnedImage(props.src, props.size, props.marks, crop))
      toast('Marked region copied', { description: `Crop at x ${crop.x}, y ${crop.y} in the full image. Paste it into the composer to send it.` })
    } catch {
      toast.error('Unable to copy the marked region', { description: 'Copy the marked image instead, or check clipboard permissions.' })
    } finally { setCopying(false) }
  }
  // Wrap inside the preview bar's width: with Copy region and Attach region the
  // row is wider than the bar (720 at most), and a plain row clipped both ends
  // on narrow windows. Wrapping keeps every label whole and one control per action.
  return <div testId="image-markup-tools" style={{
    display: 'flex', flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center', gap: 4, padding: 6, borderRadius: 14,
    maxWidth: '100%', borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.popover,
  }}>
    {TOOLS.map(({ kind, label, icon }) => <ToolButton key={kind}
      label={kind === 'crop' && !props.marks.length ? 'Crop frame, add a mark first' : label} testId={`image-markup-${kind}`}
      selected={props.tool === kind} disabled={kind === 'crop' && !props.marks.length} onClick={() => props.onTool(kind)}>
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
    {props.canDelete && <ToolButton label="Delete mark" testId="image-markup-delete" onClick={props.onDelete}>
      <Icon source={TRASH} size={14} color={t.iconSecondary} />
    </ToolButton>}
    {props.marks.length > 0 && <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
      <Button variant="ghost" size="sm" testId="image-markup-copy-region" busy={copying}
        onClick={() => void copyRegion()}>Copy region</Button>
      {props.onAttach && <Button variant="ghost" size="sm" testId="image-markup-attach-region" busy={attaching}
        onClick={() => void attachRegion()}>Attach region</Button>}
    </div>}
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
  tool: MarkupTool
  color: string
  width: number
  selected: number | null
  /** The crop frame to show while the crop tool is active. */
  crop: CropFrame | null
  onCrop: (frame: CropFrame) => void
  onSelect: (index: number | null) => void
  onAdd: (mark: Mark) => void
  /** A finished move: the whole list, one undo step. */
  onReplace: (marks: Mark[]) => void
}

const HINTS: Record<MarkupTool, string> = {
  select: 'Click a mark to select it',
  pen: 'Drag on the image to mark it',
  rect: 'Drag on the image to mark it',
  ellipse: 'Drag on the image to mark it',
  arrow: 'Drag on the image to mark it',
  number: 'Click to place a number',
  text: 'Click to add text',
  crop: 'Drag corners to resize, drag inside to move',
}

/**
 * The marks over the picture, following its zoomed box. While marking, this
 * layer takes the drag (wheel and pinch still zoom, scroll still pans);
 * otherwise it lets every pointer through, so the preview behaves as before.
 */
export function MarkupOverlay({ controller, area, size, marks, marking, hidden, tool, color, width, selected, crop, onCrop, onSelect, onAdd, onReplace }: MarkupOverlayProps) {
  const snap = useZoomSnapshot(controller)
  const [draft, setDraft] = useState<Mark | null>(null)
  const [drag, setDrag] = useState<{ index: number; from: MarkPoint; mark: Mark } | null>(null)
  const [pending, setPending] = useState<{ at: MarkPoint; value: string } | null>(null)
  const [cropDrag, setCropDrag] = useState<{ corner: CropCorner | null; from: MarkPoint; frame: CropFrame } | null>(null)
  const [cropHover, setCropHover] = useState<'nwse-resize' | 'nesw-resize' | 'move' | 'default'>('default')
  if (!snap.enabled) return null
  const box = snap.box
  const placed = drag ? marks.map((mark, i) => i === drag.index ? drag.mark : mark) : marks
  const shown = hidden ? [] : draft ? [...placed, draft] : placed
  if (!marking && !shown.length) return null
  const at = (e: PointerEvent) => e.x !== undefined && e.y !== undefined
    ? pointInImage({ x: e.x, y: e.y }, { x: area.x + box.x, y: area.y + box.y, width: box.width, height: box.height })
    : null
  const inside = (e: PointerEvent) => e.x !== undefined && e.y !== undefined
    && e.x >= area.x + box.x && e.x <= area.x + box.x + box.width
    && e.y >= area.y + box.y && e.y <= area.y + box.y + box.height
  const finish = () => {
    if (draft) { onAdd(draft); setDraft(null) }
    if (drag) {
      if (drag.mark !== marks[drag.index]) onReplace(placed)
      setDrag(null)
    }
  }
  const commitText = () => {
    if (!pending) return
    const label = pending.value.trim().slice(0, 80)
    if (label) onAdd(moveMark({ kind: 'text', points: [pending.at], color, width, label }, 0, 0, size))
    setPending(null)
  }
  const outline = selected !== null && !hidden && placed[selected] ? markBounds(placed[selected]!, size) : null
  const outlineSvg = outline
    ? `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}" viewBox="0 0 ${size.width} ${size.height}">`
      + `<rect x="${outline.x - 6}" y="${outline.y - 6}" width="${outline.width + 12}" height="${outline.height + 12}" rx="6" fill="none" stroke="#ffffff" stroke-width="${Math.max(2, size.width / Math.max(1, box.width) * 3)}"/>`
      + `<rect x="${outline.x - 6}" y="${outline.y - 6}" width="${outline.width + 12}" height="${outline.height + 12}" rx="6" fill="none" stroke="#000000" stroke-width="${Math.max(1, size.width / Math.max(1, box.width) * 1.5)}" stroke-dasharray="${size.width / Math.max(1, box.width) * 6} ${size.width / Math.max(1, box.width) * 4}"/>`
      + '</svg>'
    : null
  return <div testId="image-markup-overlay"
    onScroll={marking ? (e: PointerEvent) => {
      if (e.x !== undefined && e.y !== undefined) controller.wheel({ x: e.x, y: e.y, deltaX: e.deltaX ?? 0, deltaY: e.deltaY ?? 0, precise: e.precise !== false, modifiers: e.modifiers })
    } : undefined}
    onPinch={marking ? (e: PointerEvent) => { if (e.x !== undefined && e.y !== undefined && e.scale !== undefined) controller.pinch(e.scale, e.x, e.y) } : undefined}
    onMouseDown={marking ? (e: PointerEvent) => {
      if (e.button !== 0 || !inside(e)) return
      const point = at(e)
      if (!point) return
      if (tool === 'crop') {
        if (!crop) return
        const px = { x: point.x * size.width, y: point.y * size.height }
        const grab = 14 * size.width / Math.max(1, box.width)
        const near = cropCornerAt(crop, px, grab)
        const insideFrame = px.x >= crop.x && px.x <= crop.x + crop.width && px.y >= crop.y && px.y <= crop.y + crop.height
        if (near) setCropDrag({ corner: near, from: point, frame: crop })
        else if (insideFrame) setCropDrag({ corner: null, from: point, frame: crop })
      } else if (tool === 'select') {
        const index = markAt(marks, point, size)
        onSelect(index >= 0 ? index : null)
        if (index >= 0) setDrag({ index, from: point, mark: marks[index]! })
      } else if (tool === 'number') {
        onAdd(moveMark({ kind: 'number', points: [point], color, width, label: nextNumber(marks) }, 0, 0, size))
      } else if (tool === 'text') {
        setPending({ at: point, value: '' })
      } else {
        setDraft({ kind: tool, points: tool === 'pen' ? [point] : [point, point], color, width })
      }
    } : undefined}
    onMouseMove={marking ? (e: PointerEvent) => {
      if (tool === 'crop' && crop) {
        const hover = at(e)
        if (hover) {
          const next = cropCursor(crop, { x: hover.x * size.width, y: hover.y * size.height }, 14 * size.width / Math.max(1, box.width))
          if (next !== cropHover) setCropHover(next)
        }
      }
      if (e.pressedButton !== 0) return finish()
      const point = at(e)
      if (!point) return
      if (cropDrag) {
        const dx = (point.x - cropDrag.from.x) * size.width, dy = (point.y - cropDrag.from.y) * size.height
        onCrop(cropDrag.corner
          ? adjustCrop(cropDrag.frame, cropDrag.corner, { x: (cropDrag.corner === 'nw' || cropDrag.corner === 'sw' ? cropDrag.frame.x : cropDrag.frame.x + cropDrag.frame.width) + dx, y: (cropDrag.corner === 'nw' || cropDrag.corner === 'ne' ? cropDrag.frame.y : cropDrag.frame.y + cropDrag.frame.height) + dy }, size)
          : moveCrop(cropDrag.frame, dx, dy, size))
      }
      else if (drag) setDrag({ ...drag, mark: moveMark(marks[drag.index]!, point.x - drag.from.x, point.y - drag.from.y, size) })
      else if (draft) setDraft(draft.kind === 'pen'
        ? { ...draft, points: extendStroke(draft.points, point) }
        : { ...draft, points: [draft.points[0]!, point] })
    } : undefined}
    onMouseUp={marking ? () => { finish(); setCropDrag(null) } : undefined}
    onMouseLeave={marking ? () => { finish(); setCropDrag(null) } : undefined}
    style={{
      position: 'absolute', left: area.x, top: area.y, width: area.width, height: area.height,
      overflow: 'hidden', pointerEvents: marking ? 'auto' : 'none', cursor: marking ? (tool === 'crop' ? cropHover : tool === 'select' ? 'default' : 'crosshair') : 'default',
    }}>
    {shown.flatMap((mark, i) => [
      <svg key={`${i}-halo`} source={markLayerSvg(mark, size, '#ffffff', 1.9)}
        style={{ position: 'absolute', left: box.x, top: box.y, width: box.width, height: box.height, color: '#ffffff', pointerEvents: 'none' }} />,
      <svg key={`${i}-ink`} source={markLayerSvg(mark, size, mark.color)}
        style={{ position: 'absolute', left: box.x, top: box.y, width: box.width, height: box.height, color: mark.color, pointerEvents: 'none' }} />,
    ])}
    {shown.map((mark, i) => {
      // The words on a number or label, drawn natively over the disc or chip:
      // the svg element drops text, so the layer above carries shapes only.
      const anchor = mark.points[0]
      if (!anchor || !mark.label || (mark.kind !== 'number' && mark.kind !== 'text')) return null
      const scale = box.width / size.width
      if (mark.kind === 'number') {
        const r = numberRadius(mark, size.width) * scale
        const font = r * 1.15
        return <div key={`${i}-words`} style={{
          position: 'absolute', left: box.x + anchor.x * box.width - r, top: box.y + anchor.y * box.height - r,
          width: r * 2, height: r * 2, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none',
        }}><Label color="#ffffff" size={font} lineHeight={font} weight={700}>{mark.label}</Label></div>
      }
      const font = labelFont(mark, size.width) * scale
      return <div key={`${i}-words`} style={{
        position: 'absolute', left: box.x + anchor.x * box.width + font * 0.45, top: box.y + anchor.y * box.height,
        height: labelSize(mark, size.width).height * scale, display: 'flex', alignItems: 'center', pointerEvents: 'none',
      }}><Label color="#ffffff" size={font} lineHeight={font} weight={600}>{mark.label}</Label></div>
    })}
    {marking && tool === 'crop' && crop && <div testId="image-markup-crop-frame" role="img"
      aria-label={`Crop frame at x ${crop.x}, y ${crop.y}, ${crop.width} by ${crop.height} in the full image`}
      style={{
        position: 'absolute', left: box.x + crop.x / size.width * box.width, top: box.y + crop.y / size.height * box.height,
        width: crop.width / size.width * box.width, height: crop.height / size.height * box.height,
        borderWidth: 2, borderColor: '#ffffff', pointerEvents: 'none',
        boxShadow: [{ offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 1, color: '#000000', inset: true }],
      }}>
      {(['nw', 'ne', 'se', 'sw'] as const).map(corner => <div key={corner} style={{
        position: 'absolute', width: 10, height: 10, backgroundColor: '#ffffff', borderWidth: 1, borderColor: '#000000',
        left: corner === 'nw' || corner === 'sw' ? -6 : undefined, right: corner === 'ne' || corner === 'se' ? -6 : undefined,
        top: corner === 'nw' || corner === 'ne' ? -6 : undefined, bottom: corner === 'sw' || corner === 'se' ? -6 : undefined,
      }} />)}
    </div>}
    {outlineSvg && <svg source={outlineSvg}
      style={{ position: 'absolute', left: box.x, top: box.y, width: box.width, height: box.height, pointerEvents: 'none' }} />}
    {marking && tool === 'text' && pending && <div
      onMouseDown={(e: PointerEvent) => { e.stopPropagation?.() }}
      style={{ position: 'absolute', left: 0, right: 0, bottom: 16, display: 'flex', justifyContent: 'center', gap: 6 }}>
      <TextField testId="image-markup-text-input" label="Label text" size="sm" autoFocus width={220}
        placeholder="Label" value={pending.value}
        onChange={value => setPending({ ...pending, value })}
        onSubmit={commitText}
        onKeyDown={(e: { key?: string; stopPropagation?: () => void }) => {
          if (e.key === 'escape') { e.stopPropagation?.(); setPending(null) }
        }} />
      <Button variant="ghost" size="sm" testId="image-markup-text-add" disabled={!pending.value.trim()} onClick={commitText}>Add</Button>
    </div>}
    {marking && (!marks.length || tool === 'crop') && !draft && !pending && <div style={{ position: 'absolute', left: 0, right: 0, bottom: 16, display: 'flex', justifyContent: 'center', pointerEvents: 'none' }}>
      <div style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5, borderRadius: 999, backgroundColor: 'rgba(0, 0, 0, 0.55)' }}>
        <Label color="#ffffff" size={12}>{HINTS[tool]}</Label>
      </div>
    </div>}
  </div>
}
