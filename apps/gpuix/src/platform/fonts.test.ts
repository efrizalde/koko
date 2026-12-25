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

// Provenance record for the bundled font binaries, part of the SAST and
// provenance work in issue 16. Versions and origins live in
// THIRD_PARTY_NOTICES.md: Cal Sans 1.000, Geist and Geist Mono 1.9.2,
// Inter 4.1, JetBrains Mono 2.211 for Regular, Light, Medium and the
// italics, and 2.304 for SemiBold and Bold. Replacing a font means
// reviewing the new upstream file and updating its hash in the same diff.
const FONT_SHA256: Record<string, string> = {
  'CalSans-Regular.ttf': '2b06c45d68a9a86bc6a9af301f77fc1802c73a8edd92e7912747104f1bc99f30',
  'Geist-Italic-Variable.ttf': '4eeb1676258a06e609dda278e569081919249872daa5aa10f95bff485e9bbdf4',
  'Geist-Variable.ttf': 'b34955a09f71d9ac4b67e54cedb1825d3d5264c7992dbbafa0802080d617e241',
  'GeistMono-Italic-Variable.ttf': '0ffb9c506343953a6eda7f1818147e886f9f84d2e51c1110d1405493d9cb44e5',
  'GeistMono-Variable.ttf': '41d86e19407b1cb271be5d916fed8bb14051402270fb61cc28daf802e1a8ca63',
  'InterVariable-Italic.ttf': 'd6f1f6a172d9e588438db9f986fd5cfad7b30f644374080a8a9d4d91e344586f',
  'InterVariable.ttf': '4989b125924991b90d05b2d16e0e388c48f7d5bb8b30539bbf9c755278d0ccaf',
  'JetBrainsMono-Bold.ttf': '5590990c82e097397517f275f430af4546e1c45cff408bde4255dad142479dcb',
  'JetBrainsMono-Light.ttf': '115a4ec23404a5e1898099d0ba943a30eaa0cda3d26a558dbb9bdace877b16ba',
  'JetBrainsMono-LightItalic.ttf': 'a0355d586d199dcb4d0dc920e9ad6d56b5e8bab1ad90c1328f4d9e2c4a95634e',
  'JetBrainsMono-Medium.ttf': '0fe250dbb2c40e6378b59c98a1e0053dce561a4fa023503d7d22d063692d1d4f',
  'JetBrainsMono-MediumItalic.ttf': '062b9de82a908667f4e7d499e59d09cb5cef4f9fc99bc152693453a2247d1d80',
  'JetBrainsMono-Regular.ttf': '04166d4c51f75167d68e892fd3820d720bc66d2789ad7eaec89b5fdca2c40bc2',
  'JetBrainsMono-SemiBold.ttf': '1b3bfa1ed5665a4ce3f9feb68d2d4e40e70bf8b4b7d9a3edd418f321b4e166a0',
}

test('bundled desktop fonts match the reviewed provenance record', async () => {
  const { createHash } = await import('node:crypto')
  const { readdirSync, readFileSync } = await import('node:fs')
  const dir = new URL('../assets/fonts/', import.meta.url)
  expect(readdirSync(dir).sort()).toEqual(Object.keys(FONT_SHA256).sort())
  for (const [file, sha256] of Object.entries(FONT_SHA256)) {
    const actual = createHash('sha256').update(readFileSync(new URL(file, dir))).digest('hex')
    expect(actual, `${file} drifted from the provenance record. Review the new font, then update the record.`).toBe(sha256)
  }
})
