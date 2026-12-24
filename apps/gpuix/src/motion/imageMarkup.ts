// Marks on a previewed image (#1662, first slice): pen, rectangle, ellipse and
// arrow strokes in image-relative coordinates, so they stay put while the
// preview zooms and burn into a copy at the image's own resolution. The
// original file is never touched; copy and download carry the marks.

export type MarkKind = 'pen' | 'rect' | 'ellipse' | 'arrow'
/** A point in the image, 0 to 1 on each axis. */
export interface MarkPoint { x: number; y: number }
export interface Mark {
  kind: MarkKind
  /** Pen: the stroke. Shapes and arrow: start, then end. */
  points: MarkPoint[]
  color: string
  /** Stroke width as a fraction of the image width. */
  width: number
}
export interface MarkHistory { marks: Mark[]; undone: Mark[] }

/** Ink that reads on light and dark pictures alike (a white halo sits under it). */
export const MARK_COLORS = ['#e5484d', '#f76b15', '#30a46c', '#3e63dd'] as const
export const MARK_WIDTHS = [0.0025, 0.005, 0.01] as const
export const EMPTY_MARKS: MarkHistory = { marks: [], undone: [] }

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
  const [a, b] = mark.points
  return !!a && !!b && (Math.abs(b.x - a.x) > 0.004 || Math.abs(b.y - a.y) > 0.004)
}

export const addMark = (h: MarkHistory, mark: Mark): MarkHistory =>
  markWorthKeeping(mark) ? { marks: [...h.marks, mark], undone: [] } : h
export const undoMark = (h: MarkHistory): MarkHistory =>
  h.marks.length ? { marks: h.marks.slice(0, -1), undone: [h.marks.at(-1)!, ...h.undone] } : h
export const redoMark = (h: MarkHistory): MarkHistory =>
  h.undone.length ? { marks: [...h.marks, h.undone[0]!], undone: h.undone.slice(1) } : h

const num = (n: number) => Math.round(n * 100) / 100
/** Stroke in image pixels: never hairline-thin on a small image. */
export const strokePx = (mark: Mark, imageWidth: number) => Math.max(2, mark.width * imageWidth)

/** One mark in one colour at a stroke multiple, in image pixels. The preview
 *  paints each colour as its own layer; a burn stacks halo, then ink. */
export function markShape(mark: Mark, size: { width: number; height: number }, color: string, multiple = 1): string {
  const px = (p: MarkPoint) => ({ x: p.x * size.width, y: p.y * size.height })
  const shape = (width: number) => {
    const common = `fill="none" stroke="${color}" stroke-width="${num(width)}" stroke-linecap="round" stroke-linejoin="round"`
    const [a, b] = mark.points.map(px)
    if (!a) return ''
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

/** One mark layer as an SVG over the picture's box (the preview paints halo and ink apart). */
export function markLayerSvg(mark: Mark, size: { width: number; height: number }, color: string, multiple = 1): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}" viewBox="0 0 ${size.width} ${size.height}">${markShape(mark, size, color, multiple)}</svg>`
}

/** The marks alone as an SVG over the picture's box (the preview overlay). */
export function marksSvg(marks: Mark[], size: { width: number; height: number }): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}" viewBox="0 0 ${size.width} ${size.height}">${marks.map(m => markShapes(m, size)).join('')}</svg>`
}

export interface CropFrame { x: number; y: number; width: number; height: number }

/** The frame around every mark, padded a little and kept inside the image. Null with no marks. */
export function markedRegion(marks: Mark[], size: { width: number; height: number }): CropFrame | null {
  if (!marks.length) return null
  let minX = 1, minY = 1, maxX = 0, maxY = 0, pad = 0
  for (const mark of marks) {
    pad = Math.max(pad, strokePx(mark, size.width) * 2)
    for (const p of mark.points) {
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x)
      minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y)
    }
  }
  const grow = Math.max(pad, Math.min(size.width, size.height) * 0.04)
  const x = Math.max(0, Math.floor(minX * size.width - grow))
  const y = Math.max(0, Math.floor(minY * size.height - grow))
  const right = Math.min(size.width, Math.ceil(maxX * size.width + grow))
  const bottom = Math.min(size.height, Math.ceil(maxY * size.height + grow))
  return { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) }
}

/** Where a crop sat in the full image, in plain words for a file name or note. */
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
