import { describe, expect, test } from 'bun:test'
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { gridTargetIndex, movePalInOrder, orderPals, stepPalInOrder } from './palOrder.ts'

function pal(id: string): Pal {
  return { id, profile: { name: id } } as unknown as Pal
}

describe('palOrder', () => {
  test('applies saved order, appends new Pals in default order, and drops missing IDs', () => {
    const defaults = [pal('riri'), pal('scout'), pal('rhea'), pal('milo')]
    const ordered = orderPals(defaults, ['milo', 'deleted-pal', 'riri'])
    expect(ordered.map((p) => p.id)).toEqual(['milo', 'riri', 'scout', 'rhea'])
  })

  test('returns default order when saved order is empty', () => {
    const defaults = [pal('a'), pal('b'), pal('c')]
    expect(orderPals(defaults, []).map((p) => p.id)).toEqual(['a', 'b', 'c'])
  })

  test('movePalInOrder moves items forward, backward, and clamps bounds', () => {
    const ids = ['a', 'b', 'c', 'd']
    expect(movePalInOrder(ids, 'a', 2)).toEqual(['b', 'c', 'a', 'd'])
    expect(movePalInOrder(ids, 'd', 0)).toEqual(['d', 'a', 'b', 'c'])
    expect(movePalInOrder(ids, 'b', 99)).toEqual(['a', 'c', 'd', 'b'])
    expect(movePalInOrder(ids, 'b', -5)).toEqual(['b', 'a', 'c', 'd'])
  })

  test('stepPalInOrder moves up (-1) and down (+1) without wrapping past edges', () => {
    const ids = ['a', 'b', 'c']
    expect(stepPalInOrder(ids, 'b', -1)).toEqual(['b', 'a', 'c'])
    expect(stepPalInOrder(ids, 'b', 1)).toEqual(['a', 'c', 'b'])
    expect(stepPalInOrder(ids, 'a', -1)).toEqual(['a', 'b', 'c'])
    expect(stepPalInOrder(ids, 'c', 1)).toEqual(['a', 'b', 'c'])
  })

  test('gridTargetIndex picks hit slot first and nearest slot center otherwise', () => {
    const slots = [
      { id: 'a', rect: { x: 0, y: 0, width: 60, height: 68 } },
      { id: 'b', rect: { x: 66, y: 0, width: 60, height: 68 } },
      { id: 'c', rect: { x: 0, y: 74, width: 60, height: 68 } },
      { id: 'd', rect: { x: 66, y: 74, width: 60, height: 68 } },
    ]
    expect(gridTargetIndex(slots, 90, 20)).toBe(1)
    expect(gridTargetIndex(slots, 25, 110)).toBe(2)
    expect(gridTargetIndex(slots, 100, 110)).toBe(3)
    // Gap between row 1 and row 2 near column 1 → snaps to nearest center
    expect(gridTargetIndex(slots, 30, 72)).toBe(2)
  })
})
