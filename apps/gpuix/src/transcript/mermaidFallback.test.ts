import { expect, test } from 'bun:test'
import { diagramBody, diagramDisplaySize, diagramImageHeight, diagramLabel, diagramNote, diagramPlaceholderHeight, knownDiagramSize, rememberDiagramSize } from './mermaidFallback.ts'

test('a diagram that cannot be drawn on this platform keeps its source and says why', () => {
  expect(diagramLabel('unsupported')).toBe('Mermaid diagram')
  expect(diagramNote('unsupported')).toContain("can't be drawn on this platform")
  expect(diagramNote('unsupported')).toContain('Copy the source')
})
test('the existing loading and failed states keep their words', () => {
  expect(diagramLabel('loading')).toBe('Rendering diagram…')
  expect(diagramLabel('failed')).toBe('Mermaid source')
  expect(diagramNote('failed')).toBe('Preview unavailable. You can still copy the source.')
  expect(diagramNote('loading')).toBeNull()
  expect(diagramNote('ready')).toBeNull()
})

test('a rendering diagram shows a placeholder, never its source, unless asked', () => {
  expect(diagramBody('loading', false)).toBe('placeholder')
  expect(diagramBody('loading', true)).toBe('source')
  expect(diagramBody('ready', false)).toBe('image')
  expect(diagramBody('ready', true)).toBe('source')
  expect(diagramBody('failed', false)).toBe('source')
  expect(diagramBody('unsupported', false)).toBe('source')
})
test('the placeholder reserves a capped box instead of collapsing', () => {
  expect(diagramPlaceholderHeight(608, 384)).toBe(342)
  expect(diagramPlaceholderHeight(2000, 384)).toBe(384)
  expect(diagramPlaceholderHeight(40, 384)).toBe(96)
})
test('a known size reserves the exact picture height, tall, short, and narrow', () => {
  // Short: below the estimate floor, still exact.
  for (const [inner, size] of [[608, { width: 400, height: 1600 }], [608, { width: 2400, height: 200 }], [40, { width: 400, height: 300 }], [2000, { width: 1200, height: 900 }]] as const)
    expect(diagramPlaceholderHeight(inner, 384, size)).toBe(diagramImageHeight(inner, size))
  expect(diagramPlaceholderHeight(608, 384, { width: 2400, height: 200 })).toBeLessThan(96)
  // A broken size falls back to the estimate instead of reserving nothing.
  expect(diagramPlaceholderHeight(608, 384, { width: 0, height: 0 })).toBe(342)
})
test('a narrow tall diagram stays at natural size instead of stretching to the column', () => {
  const tall = { width: 304, height: 800 }
  expect(diagramDisplaySize(608, tall)).toEqual({ width: 304, height: 800 })
  expect(diagramImageHeight(608, tall)).toBe(800)
  expect(diagramPlaceholderHeight(608, 384, tall)).toBe(800)
  // Wider than the column still shrinks to fit it.
  expect(diagramDisplaySize(608, { width: 1216, height: 800 })).toEqual({ width: 608, height: 400 })
  // A column narrower than the diagram caps it too.
  expect(diagramDisplaySize(152, tall)).toEqual({ width: 152, height: 400 })
})
test('a drawn size is remembered by source and the memory stays bounded', () => {
  rememberDiagramSize('flowchart TD\n  A --> B', { width: 400, height: 300 })
  expect(knownDiagramSize('flowchart TD\n  A --> B')).toEqual({ width: 400, height: 300 })
  expect(knownDiagramSize('never drawn')).toBeUndefined()
  rememberDiagramSize('broken', { width: 0, height: 10 })
  expect(knownDiagramSize('broken')).toBeUndefined()
  for (let i = 0; i < 70; i++) rememberDiagramSize(`diagram ${i}`, { width: 100 + i, height: 50 })
  expect(knownDiagramSize('diagram 0')).toBeUndefined()
  expect(knownDiagramSize('diagram 69')).toEqual({ width: 169, height: 50 })
})
