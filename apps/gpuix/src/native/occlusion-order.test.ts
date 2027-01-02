import { describe, expect, test } from 'bun:test'
import { occlusionOrder } from './occlusion-order.ts'

describe('occlusionOrder', () => {
  test('bands stack preview, card, dialog, notice', () => {
    expect(occlusionOrder('preview', 99)).toBeLessThan(occlusionOrder('card', 1))
    expect(occlusionOrder('card', 99)).toBeLessThan(occlusionOrder('dialog', 1))
    expect(occlusionOrder('dialog', 99)).toBeLessThan(occlusionOrder('notice', 1))
  })

  test('later layers sit in front inside one band', () => {
    expect(occlusionOrder('dialog', 2)).toBeGreaterThan(occlusionOrder('dialog', 1))
    expect(occlusionOrder('notice', 2)).toBeGreaterThan(occlusionOrder('notice', 1))
  })

  test('a page inside a layer is cut only by layers in front of it', () => {
    const dialogPage = occlusionOrder('dialog', 5)
    expect(occlusionOrder('dialog', 5)).toBeLessThanOrEqual(dialogPage)
    expect(occlusionOrder('dialog', 6)).toBeGreaterThan(dialogPage)
    expect(occlusionOrder('notice', 1)).toBeGreaterThan(dialogPage)
    expect(occlusionOrder('card', 99)).toBeLessThan(dialogPage)
  })
})
