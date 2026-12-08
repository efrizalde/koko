import { expect, test } from 'bun:test'
import { chipPad, CHIP_ICON_GAP, fontPlan, installUiFont, INTER, uiFontFiles } from './fonts.ts'

test('Geist is the default on every platform and the UI font can be overridden', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const plan = fontPlan(platform, {})
    expect(plan.systemUi).toBe('Geist')
    expect(plan.mono).toBe('Geist Mono')
    expect(uiFontFiles(plan)).toContain('Geist-Variable.ttf')
    expect(uiFontFiles(plan)).toContain('GeistMono-Variable.ttf')
  }
  expect(fontPlan('win32', { KOKO_UI_FONT: INTER }).systemUi).toBe(INTER)
})

test('installUiFont registers the bundled faces and sets the UI family', () => {
  const registered: number[] = [], families: (string | null)[] = []
  const host = { registerFont: (bytes: Uint8Array) => registered.push(bytes.length), setSystemUiFont: (family: string | null) => families.push(family) }
  const plan = fontPlan('darwin', {})
  installUiFont(host, plan)
  expect(registered.length).toBe(uiFontFiles(plan).length)
  expect(families).toEqual(['Geist'])
})

// The room a chip reserves under its 13.3 px icon at the composer's 14 px (`chipPad`).
test('the chip pad clears the icon whichever face draws its spaces', () => {
  for (const [platform, plan] of [['win32', fontPlan('win32', {}, () => true)], ['win32', fontPlan('win32', {}, () => false)], ['linux', fontPlan('linux', {})]] as const) {
    const pad = chipPad(plan, 14, 13.3)
    expect(pad.ui, platform).toBe(true)
    expect(pad.text.trim(), platform).toBe('')
    // Wide enough for the icon and its gap, and no more than a space wider than that.
    const width = pad.text.length * plan.uiSpaceAdvance! * 14
    expect(width, platform).toBeGreaterThanOrEqual(13.3 + CHIP_ICON_GAP)
    expect(width, platform).toBeLessThan(13.3 + CHIP_ICON_GAP + plan.uiSpaceAdvance! * 14)
  }
  // Never fewer than the two spaces the native input draws under the icon, and more for a bigger icon or a narrower space.
  expect(chipPad(fontPlan('linux', {}), 14, 1).text.length).toBe(2)
  expect(chipPad(fontPlan('linux', {}), 14, 40).text.length).toBeGreaterThan(chipPad(fontPlan('linux', {}), 14, 13.3).text.length)
})
