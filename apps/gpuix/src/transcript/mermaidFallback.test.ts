import { expect, test } from 'bun:test'
import { diagramBody, diagramLabel, diagramNote, diagramPlaceholderHeight } from './mermaidFallback.ts'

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
