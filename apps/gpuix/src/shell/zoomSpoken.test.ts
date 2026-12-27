import { expect, test } from 'bun:test'
import { nextZoomSpoken, zoomSpokenLine } from './zoomSpoken.ts'

test('the spoken line matches the readout, including the largest-that-fits limit', () => {
  expect(zoomSpokenLine({ zoom: 1.1, limit: false })).toBe('110%')
  expect(zoomSpokenLine({ zoom: 1.25, limit: true })).toBe('125% · Largest that fits')
  expect(zoomSpokenLine({ zoom: 0.8, limit: false })).toBe('80%')
})

test('pressing again where the size cannot change is a fresh attempt with the same words', () => {
  const first = nextZoomSpoken(null, { zoom: 1, limit: false })
  const again = nextZoomSpoken(first, { zoom: 1, limit: false })
  expect(first).toEqual({ attempt: 1, text: '100%' })
  expect(again).toEqual({ attempt: 2, text: '100%' })
})

test('rapid presses coalesce to the size they land on', () => {
  let pending = nextZoomSpoken(null, { zoom: 1.1, limit: false })
  pending = nextZoomSpoken(pending, { zoom: 1.25, limit: false })
  pending = nextZoomSpoken(pending, { zoom: 1.5, limit: false })
  expect(pending).toEqual({ attempt: 3, text: '150%' })
})
