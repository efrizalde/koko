import { expect, test } from 'bun:test'
import { normalizePeleSvg, renderMermaidSvg } from './mermaidWorker.ts'

test('narrow SVGs get a denser raster with the same viewBox and bounded texture size', () => {
  const svg = normalizePeleSvg('<svg></svg>', 240, 480, true)
  expect(svg).toContain('viewBox="0 0 240 480"')
  expect(svg).toContain('width="724" height="1448"')
  const tall = normalizePeleSvg('<svg></svg>', 200, 8000, false)
  expect(tall).toContain('viewBox="0 0 200 8000"')
  expect(tall).toContain('height="2048"')
})

const CODE = `flowchart TD
  A[Start step] --> B{Ready?}
  B -->|yes| C[(Database)]
  B -->|no, retry later| D[Another step]
  C --> E[(Archive store)]
  D --> B`

const node = (svg: string, shape: string) => new RegExp(`pele-shape-${shape}"[^>]*>(<(?:rect|polygon|path)\\b[^>]*>)`).exec(svg)?.[1] ?? ''

test('a decision node is told apart from a step by colour as well as shape, in both themes (#391)', () => {
  for (const [dark, fill, stroke] of [[true, '#203247', '#3386d6'], [false, '#eaf3ff', '#0169cc']] as const) {
    const r = renderMermaidSvg(CODE, dark)
    expect(r.ok).toBe(true)
    if (!r.ok) continue
    expect(node(r.svg, 'diam')).toContain(`fill="${fill}"`)
    expect(node(r.svg, 'diam')).toContain(`stroke="${stroke}"`)
    expect(node(r.svg, 'rect')).not.toContain(fill)
  }
})

test('branch labels sit on a halo plate wider than the text, off the line (#391)', () => {
  const r = renderMermaidSvg(CODE, true)
  expect(r.ok).toBe(true)
  if (!r.ok) return
  const plates = [...r.svg.matchAll(/pele-edge-label"[^>]*><rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.]+)" height="([\d.]+)"[^>]*fill="([^"]+)"/g)]
  expect(plates.length).toBe(2)
  for (const plate of plates) {
    // The plate is the canvas colour, so the edge stops at its border instead of crossing the glyphs,
    // and it is padded past the label's own box (18 tall before the halo).
    expect(plate[5]).toBe('#18181b')
    expect(Number(plate[4])).toBeGreaterThan(18)
    expect(Number(plate[3])).toBeGreaterThan(20)
  }
})

test('database nodes are cards the same height as step nodes (#391)', () => {
  const r = renderMermaidSvg(CODE, false)
  expect(r.ok).toBe(true)
  if (!r.ok) return
  const step = /pele-shape-rect"[^>]*><rect[^>]*height="([\d.]+)"/.exec(r.svg)
  const stores = [...r.svg.matchAll(/pele-shape-cyl"[^>]*><path d="M[-\d.]+,([-\d.]+)A[^"]*V([-\d.]+)/g)]
  expect(step).not.toBeNull()
  expect(stores.length).toBe(2)
  for (const store of stores) expect(Number(store[2]) - Number(store[1])).toBeCloseTo(Number(step![1]))
})
