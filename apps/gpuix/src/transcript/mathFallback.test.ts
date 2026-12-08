import { describe, expect, test } from 'bun:test'
import { formulaLabel, formulaNote } from './mathFallback.ts'

describe('formulaLabel', () => {
  test('loading, unsupported and failed each name what the reader sees', () => {
    expect(formulaLabel('loading')).toBe('Typesetting…')
    expect(formulaLabel('unsupported')).toBe('Math formula')
    expect(formulaLabel('failed')).toBe('TeX source')
  })
})

describe('formulaNote', () => {
  test('only the states with something to explain carry a note', () => {
    expect(formulaNote('unsupported')).toContain("can't be typeset on this platform")
    expect(formulaNote('failed')).toContain('still copy the source')
    expect(formulaNote('loading')).toBeNull()
    expect(formulaNote('ready')).toBeNull()
  })
})
