// Pixel drawings that move by light: each cell belongs to a step, and the steps light up in turn. A mark is seven rows of
// seven cells: `.` is empty, `#` is always lit, a digit is the step the cell lights on. `PixelMark.tsx` draws them.

/** An SVG of the lit cells, merged into horizontal runs. */
export function raster(width: number, height: number, lit: (x: number, y: number) => boolean): string {
  let d = ''
  for (let y = 0; y < height; y++) {
    let start = -1
    for (let x = 0; x <= width; x++) {
      if (x < width && lit(x, y)) {
        if (start < 0) start = x
      } else if (start >= 0) {
        d += `M${start} ${y}h${x - start}v1H${start}z`
        start = -1
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}"><path d="${d}" fill="currentColor"/></svg>`
}

export const MARK_CELLS = 7

interface Drawing { rows: readonly string[]; steps: number; cycleMs: number }

export const PIXEL_MARKS = {
  /** Lines of a page, read from the top. */
  read: { steps: 8, cycleMs: 1500, rows: ['0000000', '.......', '222222.', '.......', '4444444', '.......', '66666..'] },
  /** A lens with a glint going round it. */
  search: { steps: 8, cycleMs: 1200, rows: ['.011...', '0...2..', '7...2..', '6...3..', '.554#..', '.....#.', '......#'] },
  /** A prompt being typed at. */
  run: { steps: 6, cycleMs: 1300, rows: ['.......', '#......', '.#.....', '..#....', '.#.....', '#..0123', '.......'] },
  /** A pencil over the line it writes. */
  edit: { steps: 9, cycleMs: 1400, rows: ['.....#.', '....###', '...###.', '..###..', '.##....', '.......', '0123456'] },
  /** A turning globe. */
  web: { steps: 6, cycleMs: 1500, rows: ['..###..', '.#.2.#.', '#.1.3.#', '#######', '#.1.3.#', '.#.2.#.', '..###..'] },
  /** Three agents answering in turn. */
  agents: { steps: 6, cycleMs: 1500, rows: ['...0...', '..000..', '...0...', '.......', '.2...4.', '222.444', '.2...4.'] },
  /** Lines pressing in to the middle. */
  compact: { steps: 5, cycleMs: 1500, rows: ['0000000', '.......', '.22222.', '..###..', '.22222.', '.......', '0000000'] },
  /** Something landing in a tray. */
  setup: { steps: 7, cycleMs: 1200, rows: ['...0...', '...1...', '.3.2.3.', '..333..', '...4...', '.......', '#######'] },
  /** Something leaving the tray. */
  upload: { steps: 7, cycleMs: 1200, rows: ['...4...', '..333..', '.3.2.3.', '...1...', '...0...', '.......', '#######'] },
} as const satisfies Record<string, Drawing>

export type PixelMarkKind = keyof typeof PIXEL_MARKS

/** `still` never changes; each pulse lights once a cycle, `delayMs` in. */
export interface PixelLayers { still: string | null; pulses: { source: string; delayMs: number }[]; cycleMs: number }

function markLayers({ rows, steps, cycleMs }: Drawing): PixelLayers {
  const cells = (step: string) => raster(MARK_CELLS, MARK_CELLS, (x, y) => rows[y]![x] === step)
  const used = [...new Set(rows.join(''))].filter(cell => cell >= '0' && cell <= '9').sort()
  return { still: rows.some(row => row.includes('#')) ? cells('#') : null, pulses: used.map(step => ({ source: cells(step), delayMs: (Number(step) * cycleMs) / steps })), cycleMs }
}

export const MARK_LAYERS = Object.fromEntries(Object.entries(PIXEL_MARKS).map(([kind, drawing]) => [kind, markLayers(drawing)])) as Record<PixelMarkKind, PixelLayers>

/** The twin K on the phone's grid (`apps/mobile/src/ui/palPixels.ts`), both diagonals meeting their stems on one row. */
export const LOGO_CELLS = { width: 23, height: 20 } as const
const logo = (x: number, y: number) => {
  const reach = Math.abs(y - 9.5)
  return [1, 11].some(stem => Math.abs(x - stem) <= 1 || Math.abs(x - stem - reach) <= 1.5)
}
/** The light crosses on a slant, a little ahead at the top. */
const band = (x: number, y: number) => Math.floor((x + 1 + y * 0.6) / 3.2)
const BANDS = band(LOGO_CELLS.width - 1, LOGO_CELLS.height - 1) + 1
export const LOGO_LAYERS: PixelLayers = {
  still: raster(LOGO_CELLS.width, LOGO_CELLS.height, logo),
  pulses: Array.from({ length: BANDS }, (_, i) => ({ source: raster(LOGO_CELLS.width, LOGO_CELLS.height, (x, y) => logo(x, y) && band(x, y) === i), delayMs: i * 110 })),
  cycleMs: 2400,
}
