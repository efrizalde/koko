import { describe, expect, test } from 'bun:test'
import { Edit02Icon } from '@hugeicons/core-free-icons'
import { glyph } from '../icons.tsx'
import { T } from '../transcript/glyphs.ts'
import { G } from './glyphs.ts'

describe('Changes glyph', () => {
  test('composer and transcript use the plain pencil, not the underlined one', () => {
    const underlined = glyph(Edit02Icon)
    expect(G.changes).toBe(G.pencil)
    expect(T.changes).toBe(T.pencil)
    expect(G.changes).not.toBe(underlined)
    expect(T.changes).not.toBe(underlined)
  })
})
