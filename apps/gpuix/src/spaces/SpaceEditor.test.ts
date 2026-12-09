import { describe, expect, test } from 'bun:test'
import { spaceLogoMediaType } from './SpaceEditor.tsx'

describe('spaceLogoMediaType', () => {
  test('a .jfif logo is a JPEG, like .jpg and .jpeg', () => {
    expect(spaceLogoMediaType('/logos/team.jfif')).toBe('image/jpeg')
    expect(spaceLogoMediaType('team.JFIF')).toBe('image/jpeg')
    expect(spaceLogoMediaType('team.jpg')).toBe('image/jpeg')
    expect(spaceLogoMediaType('team.jpeg')).toBe('image/jpeg')
  })

  test('the other logo types are unchanged, and the rest are refused', () => {
    expect(spaceLogoMediaType('team.png')).toBe('image/png')
    expect(spaceLogoMediaType('team.webp')).toBe('image/webp')
    expect(spaceLogoMediaType('team.gif')).toBeUndefined()
    expect(spaceLogoMediaType('team.jfif.bak')).toBeUndefined()
  })
})
