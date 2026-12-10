import type { Pen, RGB } from './vt.ts'
import { indexedColor, type TerminalPalette } from './palette.ts'

/**
 * Terminal underlines the native text decoration cannot draw: the decoration
 * always takes the text colour and a single straight line, so a run whose
 * program set an underline colour (SGR 58) or a styled underline (SGR 4:2-5)
 * is drawn with rects under the text instead, like the box-drawing glyphs.
 * Plain single underlines in the foreground colour keep the native decoration.
 */

/** The colour SGR 58 set, resolved through the palette; undefined while SGR 59 (or a reset) leaves the default. */
export function resolveUnderlineColor(pen: Pen, palette: TerminalPalette, overrides?: Map<number, RGB>): string | undefined {
  if (pen.underlineColor === undefined) return undefined
  return typeof pen.underlineColor === 'string' ? pen.underlineColor : indexedColor(pen.underlineColor, palette, overrides)
}

/** Whether this run's underline is drawn with rects rather than the native decoration. */
export function drawnUnderline(pen: Pen): boolean {
  if (pen.hidden || !(pen.underline || pen.link)) return false
  return pen.underlineColor !== undefined || (pen.underlineStyle !== undefined && pen.underlineStyle !== 1)
}

export interface UnderlineRect { x: number; y: number; w: number; h: number }

// The native decoration sits on the baseline's underline offset for the 12px
// JetBrains Mono at ROW 21.5 (measured against the native underline in the
// visual harness); drawn lines share that baseline so a coloured underline
// lines up with a plain one beside it.
const BASE = 4 // px above the row's bottom edge
const THICK = 1

/**
 * Rects for one run's underline, relative to the run's first cell. `style` is
 * the pen's underlineStyle (2 double, 3 curly, 4 dotted, 5 dashed; absent or
 * 1 is single). Widths follow the cell grid so joins between runs stay even.
 */
export function underlineRects(style: number | undefined, columns: number, cell: number, row: number): UnderlineRect[] {
  if (columns <= 0) return []
  const width = columns * cell, y = row - BASE
  switch (style) {
    case 2: // double: a second line above the first
      return [{ x: 0, y: y - 2, w: width, h: THICK }, { x: 0, y, w: width, h: THICK }]
    case 3: { // curly: a two-pixel wave, one period per cell
      const rects: UnderlineRect[] = [], step = cell / 4, lift = [1, 0, 0, 1]
      for (let x = 0, i = 0; x < width; x += step, i++) rects.push({ x, y: y - 1 + lift[i % 4]!, w: step, h: THICK })
      return rects
    }
    case 4: { // dotted: a dot every half cell
      const rects: UnderlineRect[] = [], step = cell / 2
      for (let x = 0; x < width; x += step) rects.push({ x, y, w: THICK + 0.5, h: THICK })
      return rects
    }
    case 5: { // dashed: half a cell on, half a cell off
      const rects: UnderlineRect[] = []
      for (let x = 0; x < width; x += cell) rects.push({ x, y, w: Math.min(cell / 2, width - x), h: THICK })
      return rects
    }
    default:
      return [{ x: 0, y, w: width, h: THICK }]
  }
}
