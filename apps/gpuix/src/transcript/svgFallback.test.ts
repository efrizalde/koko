import { expect, test } from 'bun:test'
import { renderSvgFence } from '../../../../packages/koko-client/src/svgFence.ts'
import { svgLabel, svgNote, svgStatus } from './svgFallback.ts'

test('a drawn picture needs no note unless it was simplified', () => {
  const clean = renderSvgFence('<svg viewBox="0 0 9 9"><rect width="9" height="9"/></svg>', false, '#111')
  expect(svgStatus(clean)).toBe('ready')
  expect(svgNote(clean)).toBeNull()
  const simplified = renderSvgFence('<svg viewBox="0 0 9 9"><rect width="9" height="9" filter="url(#b)"/></svg>', false, '#111')
  expect(svgNote(simplified)).toBe('Simplified for safe display: filters removed.')
})

test('each fallback reason keeps the source with its own note', () => {
  expect(svgLabel('oversized')).toBe('SVG source')
  expect(svgNote({ kind: 'source', reason: 'oversized' })).toContain('Too large')
  expect(svgNote({ kind: 'source', reason: 'empty' })).toContain('Nothing drawable')
  expect(svgNote({ kind: 'source', reason: 'invalid' })).toContain("couldn't be drawn safely")
})
