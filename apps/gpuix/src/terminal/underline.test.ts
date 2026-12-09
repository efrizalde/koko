import { describe, expect, test } from 'bun:test'
import { VT, type Pen } from './vt.ts'
import { terminalPalette } from './palette.ts'
import { drawnUnderline, resolveUnderlineColor, underlineRects } from './underline.ts'

const palette = terminalPalette('dark')

/** The first run of the first screen line after writing `bytes` — the parse half of parse-to-render. */
function firstPen(bytes: string): Pen {
  const vt = new VT(40, 3)
  vt.write(bytes)
  return vt.runs(vt.screen[0]!)[0]!.style
}

describe('underline colour (SGR 58/59)', () => {
  test('an RGB underline colour resolves as set, and SGR 59 clears it', () => {
    const pen = firstPen('\x1b[4;58;2;255;0;0merror')
    expect(pen).toMatchObject({ underline: true, underlineColor: 'rgb(255,0,0)' })
    expect(resolveUnderlineColor(pen, palette)).toBe('rgb(255,0,0)')
    expect(drawnUnderline(pen)).toBe(true)

    const cleared = firstPen('\x1b[4;58;2;255;0;0merror\x1b[59mplain')
    const vt = new VT(40, 3)
    vt.write('\x1b[4;58;2;255;0;0merror\x1b[59mplain')
    const runs = vt.runs(vt.screen[0]!)
    expect(runs[1]!.style.underlineColor).toBeUndefined()
    expect(resolveUnderlineColor(runs[1]!.style, palette)).toBeUndefined()
    expect(drawnUnderline(runs[1]!.style)).toBe(false) // back to the native foreground underline
    expect(cleared.underline).toBe(true)
  })

  test('indexed underline colours resolve through the palette and its OSC 4 overrides', () => {
    const pen = firstPen('\x1b[4;58;5;196mwarn')
    expect(pen.underlineColor).toBe(196)
    expect(resolveUnderlineColor(pen, palette)).toBe('rgb(255,0,0)') // 6x6x6 cube
    const themed = firstPen('\x1b[4;58;5;1mwarn')
    expect(resolveUnderlineColor(themed, palette)).toBe(palette.ansi[1])
    expect(resolveUnderlineColor(themed, terminalPalette('light'))).toBe(terminalPalette('light').ansi[1])
    const overrides = new Map([[1, [1, 2, 3] as [number, number, number]]])
    expect(resolveUnderlineColor(themed, palette, overrides)).toBe('rgb(1,2,3)')
  })

  test('colon forms parse, the colour survives SGR 24, and a reset clears it', () => {
    expect(firstPen('\x1b[4:3;58:2::10:20:30msquiggle')).toMatchObject({ underline: true, underlineStyle: 3, underlineColor: 'rgb(10,20,30)' })
    expect(firstPen('\x1b[58:5:42m\x1b[4mx')).toMatchObject({ underline: true, underlineColor: 42 })

    const vt = new VT(40, 3)
    vt.write('\x1b[4;58;5;9ma\x1b[24mb\x1b[4mc\x1b[0m\x1b[4md')
    const runs = vt.runs(vt.screen[0]!)
    expect(runs[1]!.style).toMatchObject({ underlineColor: 9 })
    expect(runs[1]!.style.underline).toBeUndefined()
    expect(drawnUnderline(runs[1]!.style)).toBe(false) // colour alone draws nothing
    expect(runs[2]!.style).toMatchObject({ underline: true, underlineColor: 9 }) // still set when the underline returns
    expect(runs[3]!.style.underlineColor).toBeUndefined() // SGR 0 cleared it
  })

  test('link runs follow the same rule, and hidden text draws no underline', () => {
    const vt = new VT(40, 3)
    vt.write('\x1b[58;2;0;255;0m\x1b]8;;https://example.com\x07link\x1b]8;;\x07')
    const pen = vt.runs(vt.screen[0]!)[0]!.style
    expect(pen.link).toBe('https://example.com')
    expect(drawnUnderline(pen)).toBe(true)
    expect(resolveUnderlineColor(pen, palette)).toBe('rgb(0,255,0)')
    expect(drawnUnderline({ underline: true, underlineColor: 1, hidden: true })).toBe(false)
    expect(drawnUnderline({ underline: true })).toBe(false)
    expect(drawnUnderline({ underline: true, underlineStyle: 3 })).toBe(true)
  })
})

describe('underline rects', () => {
  test('a single underline spans the run on the shared baseline', () => {
    expect(underlineRects(undefined, 4, 7, 21.5)).toEqual([{ x: 0, y: 17.5, w: 28, h: 1 }])
    expect(underlineRects(1, 0, 7, 21.5)).toEqual([])
  })

  test('double draws two lines, dotted and dashed segment on the cell grid', () => {
    expect(underlineRects(2, 2, 7, 21.5)).toEqual([{ x: 0, y: 15.5, w: 14, h: 1 }, { x: 0, y: 17.5, w: 14, h: 1 }])
    const dotted = underlineRects(4, 2, 7, 21.5)
    expect(dotted.map(r => r.x)).toEqual([0, 3.5, 7, 10.5])
    expect(dotted.every(r => r.y === 17.5 && r.h === 1)).toBe(true)
    expect(underlineRects(5, 3, 7, 21.5)).toEqual([{ x: 0, y: 17.5, w: 3.5, h: 1 }, { x: 7, y: 17.5, w: 3.5, h: 1 }, { x: 14, y: 17.5, w: 3.5, h: 1 }])
  })

  test('curly waves within two pixels of the baseline, one period per cell', () => {
    const curly = underlineRects(3, 2, 7, 21.5)
    expect(curly).toHaveLength(8)
    expect(curly.map(r => r.y)).toEqual([17.5, 16.5, 16.5, 17.5, 17.5, 16.5, 16.5, 17.5])
    expect(curly.every(r => r.w === 1.75 && r.h === 1)).toBe(true)
  })
})
