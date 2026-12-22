import { expect, test } from 'bun:test'
import { draftLayoutShell } from './layout.ts'

test('the live draft layout is measured through a size-less wrapper and an absolute fill', () => {
  const { outer, inner } = draftLayoutShell(false, 32)
  expect(outer).toEqual({ position: 'relative', display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 })
  expect(inner).toEqual({ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, display: 'flex', flexDirection: 'column', paddingLeft: 32, paddingRight: 32 })
})

test('the frozen exit keeps its absolute placement and shares the same definite inner box', () => {
  const { outer, inner } = draftLayoutShell(true, 20)
  expect(outer).toEqual({ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, pointerEvents: 'none', display: 'flex', flexDirection: 'column' })
  expect(inner).toEqual({ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, display: 'flex', flexDirection: 'column', paddingLeft: 20, paddingRight: 20 })
})
