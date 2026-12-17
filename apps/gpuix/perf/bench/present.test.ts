import { expect, test } from 'bun:test'
import { presentationOverlap } from './present.ts'

const columns = ['MsRenderPresentLatency', 'TimeInMs']
test('counts earlier unfinished presents, even when they finish out of order', () => {
  const stats = presentationOverlap(columns, [['60', '0'], ['10', '1'], ['2', '3'], ['4', '40'], ['1', '75']])
  expect(stats.pendingAtPresent.max).toBe(2)
  expect(stats.withPending).toBe(3)
  expect(stats.gapsOver33).toBe(2)
  expect(stats.gapsWithPending).toBe(1)
})

test('identifies a late Present followed immediately by another', () => {
  const stats = presentationOverlap(columns, [['2', '0'], ['2', '27'], ['2', '32'], ['2', '53']])
  expect(stats.over20).toBe(2)
  expect(stats.followedWithin6).toBe(1)
})

test('rejects missing GPU data and unsorted traces', () => {
  expect(() => presentationOverlap([], [])).toThrow()
  expect(() => presentationOverlap(columns, [['NA', '0']])).toThrow()
  expect(() => presentationOverlap(columns, [['1', '3'], ['1', '2']])).toThrow()
})
