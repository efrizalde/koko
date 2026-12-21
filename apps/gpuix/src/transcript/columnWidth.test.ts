import { describe, expect, test } from 'bun:test'
import {
  COLUMN_PERCENT_DEFAULT, MESSAGE_COLUMN_DEFAULT, STANDARD_COLUMN, clampColumnPercent,
  effectiveColumnWidth, isMessageColumnCustomized, messageRailFits, normalizeMessageColumn,
} from './columnWidth.ts'

describe('message column width', () => {
  test('standard is the existing column; wide scales it', () => {
    expect(effectiveColumnWidth(MESSAGE_COLUMN_DEFAULT)).toBe(STANDARD_COLUMN)
    expect(effectiveColumnWidth({ layout: 'wide', percent: 100 })).toBe(STANDARD_COLUMN)
    expect(effectiveColumnWidth({ layout: 'wide', percent: 125 })).toBe(920)
    expect(effectiveColumnWidth({ layout: 'wide', percent: 80 })).toBe(589)
  })

  test('the rail needs a full gutter on each side of a centred split column', () => {
    expect(messageRailFits(false, 480, STANDARD_COLUMN)).toBe(true)
    expect(messageRailFits(true, 480, STANDARD_COLUMN)).toBe(false)
    expect(messageRailFits(true, 847, STANDARD_COLUMN)).toBe(false)
    expect(messageRailFits(true, 848, STANDARD_COLUMN)).toBe(true)
    expect(messageRailFits(true, 848, effectiveColumnWidth(MESSAGE_COLUMN_DEFAULT, 125))).toBe(false)
  })

  test('a preview overrides without changing the saved setting', () => {
    const saved = { layout: 'standard' as const, percent: COLUMN_PERCENT_DEFAULT }
    expect(effectiveColumnWidth(saved, 140)).toBe(1030)
    expect(effectiveColumnWidth(saved, null)).toBe(STANDARD_COLUMN)
    expect(MESSAGE_COLUMN_DEFAULT).toEqual(saved)
  })

  test('stored values normalize and clamp', () => {
    expect(normalizeMessageColumn(null)).toEqual(MESSAGE_COLUMN_DEFAULT)
    expect(normalizeMessageColumn({ layout: 'huge', percent: 999 })).toEqual({ layout: 'standard', percent: 140 })
    expect(normalizeMessageColumn({ layout: 'wide', percent: 12 })).toEqual({ layout: 'wide', percent: 80 })
    expect(clampColumnPercent('wide')).toBe(COLUMN_PERCENT_DEFAULT)
  })

  test('customized means layout or percent moved from default', () => {
    expect(isMessageColumnCustomized(MESSAGE_COLUMN_DEFAULT)).toBe(false)
    expect(isMessageColumnCustomized({ layout: 'wide', percent: COLUMN_PERCENT_DEFAULT })).toBe(true)
    expect(isMessageColumnCustomized({ layout: 'standard', percent: 120 })).toBe(true)
  })
})
