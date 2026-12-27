// Marks on a previewed image (#1662): pen, rectangle, ellipse and arrow
// strokes, numbered markers and text labels, in image-relative coordinates,
// so they stay put while the preview zooms and burn into a copy at the
// image's own resolution. The original file is never touched; copy and
// download carry the marks.

export type MarkKind = 'pen' | 'rect' | 'ellipse' | 'arrow' | 'number' | 'text'
/** A point in the image, 0 to 1 on each axis. */
export interface MarkPoint { x: number; y: number }
export interface Mark {
  kind: MarkKind
  /** Pen: the stroke. Shapes and arrow: start, then end. Number and text: the anchor. */
  points: MarkPoint[]
  color: string
  /** Stroke width as a fraction of the image width. */
  width: number
  /** Number: its digit. Text: the words. */
  label?: string
}
/** Snapshots, so adding, moving and deleting a mark all undo the same way. */
export interface MarkHistory { marks: Mark[]; past: Mark[][]; future: Mark[][] }

/** Ink that reads on light and dark pictures alike (a white halo sits under it). */
export const MARK_COLORS = ['#e5484d', '#f76b15', '#30a46c', '#3e63dd'] as const
export const MARK_WIDTHS = [0.0025, 0.005, 0.01] as const
export const EMPTY_MARKS: MarkHistory = { marks: [], past: [], future: [] }

export const clampPoint = (p: MarkPoint): MarkPoint => ({
  x: Math.min(1, Math.max(0, p.x)),
  y: Math.min(1, Math.max(0, p.y)),
})

/** A window point as an image point, given the picture's box in the window. */
export function pointInImage(at: MarkPoint, box: { x: number; y: number; width: number; height: number }): MarkPoint {
  return clampPoint({ x: (at.x - box.x) / Math.max(1, box.width), y: (at.y - box.y) / Math.max(1, box.height) })
}

/** Keep a pen stroke light: a new point only once it has moved a little. */
export function extendStroke(points: MarkPoint[], next: MarkPoint): MarkPoint[] {
  const last = points.at(-1)
  if (last && Math.hypot(next.x - last.x, next.y - last.y) < 0.002) return points
  return [...points, clampPoint(next)]
}

/** A finished mark worth keeping: a shape needs some size, a pen some travel. */
export function markWorthKeeping(mark: Mark): boolean {
  if (mark.kind === 'pen') return mark.points.length > 1
  if (mark.kind === 'number') return !!mark.points[0] && !!mark.label
  if (mark.kind === 'text') return !!mark.points[0] && !!mark.label?.trim()
  const [a, b] = mark.points
  return !!a && !!b && (Math.abs(b.x - a.x) > 0.004 || Math.abs(b.y - a.y) > 0.004)
}

/** The next numbered marker: one past the highest still on the image, so a
 *  number a reader already quoted never changes under them. */
export function nextNumber(marks: Mark[]): string {
  let highest = 0
  for (const mark of marks) if (mark.kind === 'number') highest = Math.max(highest, Number(mark.label) || 0)
  return String(highest + 1)
}

export const addMark = (h: MarkHistory, mark: Mark): MarkHistory =>
  markWorthKeeping(mark) ? { marks: [...h.marks, mark], past: [...h.past, h.marks], future: [] } : h
/** A move or a delete: the whole list, one undo step. */
export const replaceMarks = (h: MarkHistory, marks: Mark[]): MarkHistory =>
  marks === h.marks ? h : { marks, past: [...h.past, h.marks], future: [] }
export const undoMark = (h: MarkHistory): MarkHistory =>
  h.past.length ? { marks: h.past.at(-1)!, past: h.past.slice(0, -1), future: [h.marks, ...h.future] } : h
export const redoMark = (h: MarkHistory): MarkHistory =>
  h.future.length ? { marks: h.future[0]!, past: [...h.past, h.marks], future: h.future.slice(1) } : h

const num = (n: number) => Math.round(n * 100) / 100
/** Stroke in image pixels: never hairline-thin on a small image. */
export const strokePx = (mark: Mark, imageWidth: number) => Math.max(2, mark.width * imageWidth)

/** A numbered marker's radius in image pixels: big enough to read at a glance. */
export const numberRadius = (mark: Mark, imageWidth: number) => Math.max(13, strokePx(mark, imageWidth) * 3)
/** A text label's font size in image pixels, tied to the chosen width. */
export const labelFont = (mark: Mark, imageWidth: number) => Math.max(16, strokePx(mark, imageWidth) * 4.5)
/** A text label's chip size in image pixels (a rough measure; the chip pads it). */
export function labelSize(mark: Mark, imageWidth: number): { width: number; height: number } {
  const font = labelFont(mark, imageWidth)
  return { width: Math.ceil((mark.label?.length ?? 0) * font * 0.62 + font * 0.9), height: Math.ceil(font * 1.55) }
}

const escapeXml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** One mark in one colour at a stroke multiple, in image pixels. The preview
 *  paints each colour as its own layer; a burn stacks halo, then ink. */
export function markShape(mark: Mark, size: { width: number; height: number }, color: string, multiple = 1, words = true): string {
  const px = (p: MarkPoint) => ({ x: p.x * size.width, y: p.y * size.height })
  const shape = (width: number) => {
    const common = `fill="none" stroke="${color}" stroke-width="${num(width)}" stroke-linecap="round" stroke-linejoin="round"`
    const [a, b] = mark.points.map(px)
    if (!a) return ''
    if (mark.kind === 'number') {
      const r = numberRadius(mark, size.width)
      if (color === '#ffffff') return `<circle cx="${num(a.x)}" cy="${num(a.y)}" r="${num(r + width)}" fill="#ffffff"/>`
      return `<circle cx="${num(a.x)}" cy="${num(a.y)}" r="${num(r)}" fill="${color}"/>`
        + (words ? `<text x="${num(a.x)}" y="${num(a.y)}" fill="#ffffff" font-family="sans-serif" font-size="${num(r * 1.15)}" font-weight="700" text-anchor="middle" dominant-baseline="central">${escapeXml(mark.label ?? '')}</text>` : '')
    }
    if (mark.kind === 'text') {
      const font = labelFont(mark, size.width)
      const chip = labelSize(mark, size.width)
      const grow = color === '#ffffff' ? width : 0
      const box = `<rect x="${num(a.x - grow)}" y="${num(a.y - grow)}" width="${num(chip.width + grow * 2)}" height="${num(chip.height + grow * 2)}" rx="${num(font * 0.35 + grow)}" fill="${color}"/>`
      if (color === '#ffffff' || !words) return box
      return box + `<text x="${num(a.x + font * 0.45)}" y="${num(a.y + chip.height / 2)}" fill="#ffffff" font-family="sans-serif" font-size="${num(font)}" font-weight="600" dominant-baseline="central">${escapeXml(mark.label ?? '')}</text>`
    }
    if (mark.kind === 'pen') {
      const d = mark.points.map((p, i) => `${i ? 'L' : 'M'}${num(px(p).x)} ${num(px(p).y)}`).join('')
      return `<path d="${d}" ${common}/>`
    }
    if (!b) return ''
    if (mark.kind === 'rect') {
      const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y)
      return `<rect x="${num(x)}" y="${num(y)}" width="${num(Math.abs(b.x - a.x))}" height="${num(Math.abs(b.y - a.y))}" rx="${num(width)}" ${common}/>`
    }
    if (mark.kind === 'ellipse') {
      return `<ellipse cx="${num((a.x + b.x) / 2)}" cy="${num((a.y + b.y) / 2)}" rx="${num(Math.abs(b.x - a.x) / 2)}" ry="${num(Math.abs(b.y - a.y) / 2)}" ${common}/>`
    }
    // Arrow: shaft plus a head sized off the stroke, angled back from the tip.
    const angle = Math.atan2(b.y - a.y, b.x - a.x)
    const head = Math.max(10, width * 3.5)
    const wing = (turn: number) => `${num(b.x - head * Math.cos(angle + turn))} ${num(b.y - head * Math.sin(angle + turn))}`
    return `<path d="M${num(a.x)} ${num(a.y)}L${num(b.x)} ${num(b.y)}M${wing(0.45)}L${num(b.x)} ${num(b.y)}L${wing(-0.45)}" ${common}/>`
  }
  return shape(strokePx(mark, size.width) * multiple)
}

/** One mark as SVG shapes in image pixels, halo first so ink reads on any picture. */
export const markShapes = (mark: Mark, size: { width: number; height: number }) =>
  markShape(mark, size, '#ffffff', 1.9) + markShape(mark, size, mark.color)

/** One mark layer as an SVG over the picture's box (the preview paints halo and ink apart).
 *  No words here: the native svg element drops text, so the preview draws the
 *  number and label itself; only the burned copy carries SVG text. */
export function markLayerSvg(mark: Mark, size: { width: number; height: number }, color: string, multiple = 1): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}" viewBox="0 0 ${size.width} ${size.height}">${markShape(mark, size, color, multiple, false)}</svg>`
}

/** The marks alone as an SVG over the picture's box (the preview overlay). */
export function marksSvg(marks: Mark[], size: { width: number; height: number }): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}" viewBox="0 0 ${size.width} ${size.height}">${marks.map(m => markShapes(m, size)).join('')}</svg>`
}

export interface CropFrame { x: number; y: number; width: number; height: number }

/** A mark's box in image pixels, marker and label extents included. */
export function markBounds(mark: Mark, size: { width: number; height: number }): CropFrame {
  const [a] = mark.points
  if (mark.kind === 'number' && a) {
    const r = numberRadius(mark, size.width)
    return { x: a.x * size.width - r, y: a.y * size.height - r, width: r * 2, height: r * 2 }
  }
  if (mark.kind === 'text' && a) {
    const chip = labelSize(mark, size.width)
    return { x: a.x * size.width, y: a.y * size.height, width: chip.width, height: chip.height }
  }
  let minX = 1, minY = 1, maxX = 0, maxY = 0
  for (const p of mark.points) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x)
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y)
  }
  const pad = strokePx(mark, size.width)
  return { x: minX * size.width - pad, y: minY * size.height - pad, width: (maxX - minX) * size.width + pad * 2, height: (maxY - minY) * size.height + pad * 2 }
}

const segmentDistance = (p: MarkPoint, a: MarkPoint, b: MarkPoint, size: { width: number; height: number }) => {
  const px = p.x * size.width, py = p.y * size.height
  const ax = a.x * size.width, ay = a.y * size.height, bx = b.x * size.width, by = b.y * size.height
  const dx = bx - ax, dy = by - ay
  const t = dx || dy ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

/** The topmost mark under a point, or -1. A generous grab width, in image pixels. */
export function markAt(marks: Mark[], point: MarkPoint, size: { width: number; height: number }): number {
  for (let i = marks.length - 1; i >= 0; i--) {
    const mark = marks[i]!
    const grab = Math.max(14, strokePx(mark, size.width) * 2)
    if (mark.kind === 'number' || mark.kind === 'text') {
      const box = markBounds(mark, size)
      const x = point.x * size.width, y = point.y * size.height
      if (x >= box.x - 6 && x <= box.x + box.width + 6 && y >= box.y - 6 && y <= box.y + box.height + 6) return i
      continue
    }
    if (mark.kind === 'rect' || mark.kind === 'ellipse') {
      const [a, b] = mark.points
      if (!a || !b) continue
      const corners = [
        { x: a.x, y: a.y }, { x: b.x, y: a.y }, { x: b.x, y: b.y }, { x: a.x, y: b.y },
      ]
      if (corners.some((c, j) => segmentDistance(point, c, corners[(j + 1) % 4]!, size) <= grab)) return i
      continue
    }
    for (let j = 1; j < mark.points.length; j++) {
      if (segmentDistance(point, mark.points[j - 1]!, mark.points[j]!, size) <= grab) return i
    }
  }
  return -1
}

/** A mark shifted by an image-relative delta, kept inside the image. */
export function moveMark(mark: Mark, dx: number, dy: number, size: { width: number; height: number }): Mark {
  const box = markBounds(mark, size)
  const shiftX = Math.min(Math.max(dx, -box.x / size.width), (size.width - box.x - box.width) / size.width)
  const shiftY = Math.min(Math.max(dy, -box.y / size.height), (size.height - box.y - box.height) / size.height)
  return { ...mark, points: mark.points.map(p => ({ x: p.x + shiftX, y: p.y + shiftY })) }
}

/** The frame around every mark, padded a little and kept inside the image. Null with no marks. */
export function markedRegion(marks: Mark[], size: { width: number; height: number }): CropFrame | null {
  if (!marks.length) return null
  let left = size.width, top = size.height, right = 0, bottom = 0, pad = 0
  for (const mark of marks) {
    pad = Math.max(pad, strokePx(mark, size.width) * 2)
    const box = markBounds(mark, size)
    left = Math.min(left, box.x); top = Math.min(top, box.y)
    right = Math.max(right, box.x + box.width); bottom = Math.max(bottom, box.y + box.height)
  }
  const grow = Math.max(pad, Math.min(size.width, size.height) * 0.04)
  const x = Math.max(0, Math.floor(left - grow))
  const y = Math.max(0, Math.floor(top - grow))
  const far = Math.min(size.width, Math.ceil(right + grow))
  const deep = Math.min(size.height, Math.ceil(bottom + grow))
  return { x, y, width: Math.max(1, far - x), height: Math.max(1, deep - y) }
}

export type CropCorner = 'nw' | 'ne' | 'se' | 'sw'

/** The smallest crop worth copying, in image pixels. */
const MIN_CROP = 16

/** A crop frame with one corner dragged to a point in image pixels. The frame
 *  stays inside the image and never shrinks below a usable size, so the
 *  opposite corner stays put. */
export function adjustCrop(frame: CropFrame, corner: CropCorner, at: { x: number; y: number }, size: { width: number; height: number }): CropFrame {
  const minW = Math.min(MIN_CROP, size.width), minH = Math.min(MIN_CROP, size.height)
  let left = frame.x, top = frame.y, right = frame.x + frame.width, bottom = frame.y + frame.height
  if (corner === 'nw' || corner === 'sw') left = Math.min(Math.max(0, Math.round(at.x)), right - minW)
  if (corner === 'ne' || corner === 'se') right = Math.max(Math.min(size.width, Math.round(at.x)), left + minW)
  if (corner === 'nw' || corner === 'ne') top = Math.min(Math.max(0, Math.round(at.y)), bottom - minH)
  if (corner === 'sw' || corner === 'se') bottom = Math.max(Math.min(size.height, Math.round(at.y)), top + minH)
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/** A crop frame shifted by image pixels, kept inside the image. */
export function moveCrop(frame: CropFrame, dx: number, dy: number, size: { width: number; height: number }): CropFrame {
  return {
    ...frame,
    x: Math.min(Math.max(0, Math.round(frame.x + dx)), Math.max(0, size.width - frame.width)),
    y: Math.min(Math.max(0, Math.round(frame.y + dy)), Math.max(0, size.height - frame.height)),
  }
}

/** Where a crop sat in the full image, in plain words for a file name or note. */
/** The corner within grab distance of a point in image pixels, if any. */
export function cropCornerAt(frame: CropFrame, at: { x: number; y: number }, grab: number): CropCorner | null {
  const corners: { corner: CropCorner; x: number; y: number }[] = [
    { corner: 'nw', x: frame.x, y: frame.y }, { corner: 'ne', x: frame.x + frame.width, y: frame.y },
    { corner: 'se', x: frame.x + frame.width, y: frame.y + frame.height }, { corner: 'sw', x: frame.x, y: frame.y + frame.height },
  ]
  return corners.find(c => Math.hypot(at.x - c.x, at.y - c.y) <= grab)?.corner ?? null
}

/** Pointer shape over the crop frame: resize at corners, move inside. */
export function cropCursor(frame: CropFrame, at: { x: number; y: number }, grab: number): 'nwse-resize' | 'nesw-resize' | 'move' | 'default' {
  const corner = cropCornerAt(frame, at, grab)
  if (corner) return corner === 'nw' || corner === 'se' ? 'nwse-resize' : 'nesw-resize'
  const inside = at.x >= frame.x && at.x <= frame.x + frame.width && at.y >= frame.y && at.y <= frame.y + frame.height
  return inside ? 'move' : 'default'
}

export const regionNote = (crop: CropFrame, size: { width: number; height: number }) =>
  `x${crop.x}-y${crop.y}-of-${size.width}x${size.height}`

/**
 * The picture with its marks burned in, as a standalone SVG to rasterize.
 * With a crop, only that frame shows; the marks keep their full-image places.
 */
export function compositeSvg(dataUri: string, size: { width: number; height: number }, marks: Mark[], crop?: CropFrame): string {
  const frame = crop ?? { x: 0, y: 0, width: size.width, height: size.height }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${frame.width}" height="${frame.height}" viewBox="${frame.x} ${frame.y} ${frame.width} ${frame.height}">`
    + `<image href="${dataUri}" x="0" y="0" width="${size.width}" height="${size.height}"/>`
    + marks.map(m => markShapes(m, size)).join('')
    + '</svg>'
}

/** Raster scale for a burn: full resolution, capped so a huge image stays sane. */
export function burnScale(width: number, height: number): number {
  const pixels = width * height
  const cap = 24_000_000
  return pixels <= cap ? 1 : Math.sqrt(cap / pixels)
}
