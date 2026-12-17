import { describe, expect, test } from 'bun:test'
import { Edit02Icon, LockKeyholeIcon, LockOpenIcon } from '@hugeicons/core-free-icons'
import { attentionDotColor, glyph, ICONS } from '../icons.tsx'
import { T } from '../transcript/glyphs.ts'
import { G } from './glyphs.ts'

describe('Changes glyph', () => {
  test('composer and transcript share one compare glyph, distinct from the edit pencil', () => {
    const underlined = glyph(Edit02Icon)
    expect(G.changes).toBe(T.changes)
    expect(G.changes).not.toBe(G.pencil)
    expect(T.changes).not.toBe(T.pencil)
    expect(G.changes).not.toBe(underlined)
    expect(T.changes).not.toBe(underlined)
  })
})

describe('attention language', () => {
  test('permission modes pair the closed padlock with the open one', () => {
    expect(G.lock).toBe(glyph(LockKeyholeIcon))
    expect(G.lockOpen).toBe(glyph(LockOpenIcon))
    expect(G.lock).not.toBe(G.lockOpen)
  })

  test('the raised hand is gone from both desktop icon sets', () => {
    expect('hand' in G).toBe(false)
    expect('hand' in ICONS).toBe(false)
  })

  test('the attention dot is amber in both variants', () => {
    expect(attentionDotColor('light')).toBe('#fe9a00')
    expect(attentionDotColor('dark')).toBe('rgba(255, 210, 48, 0.9)')
  })
})
