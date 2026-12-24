import { expect, test } from 'bun:test'
import {
  addMark, adjustCrop, burnScale, cropCornerAt, cropCursor, compositeSvg, EMPTY_MARKS, extendStroke, markAt, markedRegion,
  marksSvg, moveCrop, moveMark, nextNumber, pointInImage, redoMark, regionNote, replaceMarks, undoMark, type Mark,
} from './imageMarkup.ts'

const rect: Mark = { kind: 'rect', points: [{ x: 0.25, y: 0.5 }, { x: 0.75, y: 0.25 }], color: '#e5484d', width: 0.005 }
const pen: Mark = { kind: 'pen', points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.3 }], color: '#3e63dd', width: 0.0025 }
const size = { width: 1000, height: 500 }

test('a window point maps into the image and clamps at its edges', () => {
  const box = { x: 100, y: 50, width: 400, height: 200 }
  expect(pointInImage({ x: 300, y: 150 }, box)).toEqual({ x: 0.5, y: 0.5 })
  expect(pointInImage({ x: -20, y: 999 }, box)).toEqual({ x: 0, y: 1 })
})

test('a pen stroke skips points that barely moved', () => {
  const points = extendStroke([{ x: 0.5, y: 0.5 }], { x: 0.5005, y: 0.5 })
  expect(points).toHaveLength(1)
  expect(extendStroke(points, { x: 0.52, y: 0.5 })).toHaveLength(2)
})

test('history adds, undoes and redoes, and a new mark clears the redo stack', () => {
  let h = addMark(EMPTY_MARKS, rect)
  h = addMark(h, pen)
  expect(h.marks).toHaveLength(2)
  h = undoMark(h)
  expect(h.marks).toEqual([rect])
  h = redoMark(h)
  expect(h.marks).toHaveLength(2)
  h = addMark(undoMark(h), rect)
  expect(h.future).toEqual([])
  // A click with no drag is not a mark.
  expect(addMark(EMPTY_MARKS, { ...rect, points: [{ x: 0.5, y: 0.5 }, { x: 0.501, y: 0.5 }] }).marks).toEqual([])
})

test('marks draw at image pixels with a halo under the ink', () => {
  const svg = marksSvg([rect], size)
  expect(svg).toContain('viewBox="0 0 1000 500"')
  expect(svg).toContain('<rect x="250" y="125" width="500" height="125"')
  expect(svg.indexOf('#ffffff')).toBeLessThan(svg.indexOf('#e5484d'))
})

test('an arrow gets a head at its tip', () => {
  const arrow: Mark = { kind: 'arrow', points: [{ x: 0, y: 0.5 }, { x: 0.5, y: 0.5 }], color: '#30a46c', width: 0.01 }
  const svg = marksSvg([arrow], size)
  // Shaft to the tip at 500,250, then two wings back from it.
  expect(svg).toContain('M0 250L500 250M')
  expect(svg).toContain('L500 250L')
})

test('the marked region frames every mark, padded and inside the image', () => {
  expect(markedRegion([], size)).toBeNull()
  const crop = markedRegion([rect, pen], size)!
  expect(crop.x).toBeLessThanOrEqual(100)
  expect(crop.y).toBeLessThanOrEqual(50)
  expect(crop.x + crop.width).toBeGreaterThanOrEqual(750)
  expect(crop.y + crop.height).toBeGreaterThanOrEqual(250)
  expect(crop.x).toBeGreaterThanOrEqual(0)
  expect(crop.y + crop.height).toBeLessThanOrEqual(500)
  expect(regionNote(crop, size)).toContain('of-1000x500')
})

test('a composite burns the marks over the picture, cropped to the frame when asked', () => {
  const full = compositeSvg('data:image/png;base64,AA==', size, [rect])
  expect(full).toContain('viewBox="0 0 1000 500"')
  expect(full).toContain('<image href="data:image/png;base64,AA=="')
  const crop = markedRegion([rect], size)!
  const cut = compositeSvg('data:image/png;base64,AA==', size, [rect], crop)
  expect(cut).toContain(`viewBox="${crop.x} ${crop.y} ${crop.width} ${crop.height}"`)
  expect(cut).toContain(`width="${crop.width}"`)
})

test('a burn is full resolution until the pixel cap', () => {
  expect(burnScale(1920, 1080)).toBe(1)
  expect(burnScale(8000, 6000)).toBeLessThan(1)
  expect(8000 * 6000 * burnScale(8000, 6000) ** 2).toBeCloseTo(24_000_000, -3)
})

const number = (label: string, x = 0.5, y = 0.5): Mark =>
  ({ kind: 'number', points: [{ x, y }], color: '#e5484d', width: 0.005, label })
const text = (label: string, x = 0.2, y = 0.2): Mark =>
  ({ kind: 'text', points: [{ x, y }], color: '#3e63dd', width: 0.005, label })

test('numbered markers count past the highest still on the image', () => {
  expect(nextNumber([])).toBe('1')
  expect(nextNumber([number('1'), number('3'), rect])).toBe('4')
  const svg = marksSvg([number('2')], size)
  expect(svg).toContain('>2</text>')
  expect(svg).toContain('fill="#e5484d"')
  // The white halo circle sits under the ink circle.
  expect(svg.indexOf('#ffffff')).toBeLessThan(svg.indexOf('#e5484d'))
})

test('a text label burns as a chip with its words escaped', () => {
  const svg = marksSvg([text('this <button> & that')], size)
  expect(svg).toContain('this &lt;button&gt; &amp; that')
  expect(svg).not.toContain('<button>')
  // An empty label is not a mark.
  expect(addMark(EMPTY_MARKS, text('  ')).marks).toEqual([])
  // The region frames the whole chip, not just its anchor.
  const crop = markedRegion([text('a long label here', 0.8, 0.8)], size)!
  expect(crop.x + crop.width).toBeGreaterThan(800)
  expect(crop.y + crop.height).toBeGreaterThan(400)
})

test('select finds the topmost mark under the point and misses empty picture', () => {
  const marks = [rect, number('1', 0.5, 0.375)]
  expect(markAt(marks, { x: 0.5, y: 0.375 }, size)).toBe(1)
  expect(markAt(marks, { x: 0.25, y: 0.375 }, size)).toBe(0)
  expect(markAt(marks, { x: 0.5, y: 0.9 }, size)).toBe(-1)
  expect(markAt([text('label')], { x: 0.25, y: 0.25 }, size)).toBe(0)
  expect(markAt([pen], { x: 0.15, y: 0.2 }, size)).toBe(0)
})

test('moving a mark keeps it inside the image, and move and delete undo', () => {
  const moved = moveMark(number('1', 0.95, 0.5), 0.5, -0.9, size)
  expect(moved.points[0]!.x).toBeLessThan(1)
  expect(moved.points[0]!.y).toBeGreaterThan(0)
  let h = addMark(addMark(EMPTY_MARKS, rect), number('1'))
  h = replaceMarks(h, [rect, moved])
  expect(h.marks[1]).toEqual(moved)
  h = undoMark(h)
  expect(h.marks[1]).toEqual(number('1'))
  h = replaceMarks(h, [rect])
  expect(h.marks).toEqual([rect])
  expect(undoMark(h).marks).toHaveLength(2)
  expect(redoMark(undoMark(h)).marks).toEqual([rect])
})

test('a crop corner drags inside the image and never below a usable size', () => {
  const frame = { x: 100, y: 50, width: 400, height: 200 }
  expect(adjustCrop(frame, 'se', { x: 700, y: 400 }, size)).toEqual({ x: 100, y: 50, width: 600, height: 350 })
  expect(adjustCrop(frame, 'nw', { x: -50, y: -50 }, size)).toEqual({ x: 0, y: 0, width: 500, height: 250 })
  // Dragging a corner past the opposite side stops at the minimum, it does not flip.
  expect(adjustCrop(frame, 'se', { x: 0, y: 0 }, size)).toEqual({ x: 100, y: 50, width: 16, height: 16 })
  expect(moveCrop(frame, 900, -900, size)).toEqual({ x: 600, y: 0, width: 400, height: 200 })
  expect(cropCornerAt(frame, { x: 105, y: 55 }, 14)).toBe('nw')
  expect(cropCornerAt(frame, { x: 300, y: 150 }, 14)).toBeNull()
  expect(cropCursor(frame, { x: 100, y: 50 }, 14)).toBe('nwse-resize')
  expect(cropCursor(frame, { x: 500, y: 50 }, 14)).toBe('nesw-resize')
  expect(cropCursor(frame, { x: 300, y: 150 }, 14)).toBe('move')
  expect(cropCursor(frame, { x: 900, y: 450 }, 14)).toBe('default')
})
