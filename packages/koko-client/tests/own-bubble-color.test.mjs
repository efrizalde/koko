import assert from "node:assert/strict"
import test from "node:test"
import {
  OWN_BUBBLE_PRESETS,
  convergeOwnBubbleFill,
  normalizeOwnBubbleColor,
  ownBubbleFill,
  ownBubblePresetFor,
} from "../src/ownBubbleColor.ts"

// Mobile theme ink: dark ink in light mode, light ink in dark mode.
const INKS = ["#121d28", "#f4f7fa"]

function luminance(hex) {
  const value = parseInt(hex.slice(1), 16)
  const lin = (channel) => {
    const x = channel / 255
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin((value >> 16) & 255) + 0.7152 * lin((value >> 8) & 255) + 0.0722 * lin(value & 255)
}
const contrast = (a, b) =>
  (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05)

test("every preset converges to a fill both mobile inks read on", () => {
  for (const preset of OWN_BUBBLE_PRESETS) {
    if (!preset.hex) continue
    for (const ink of INKS)
      assert.ok(contrast(ink, convergeOwnBubbleFill(preset.hex, ink)) >= 4.5, `${preset.id} under ${ink}`)
  }
})

test("a mid-luminance ink still converges to a fill it reads on", () => {
  // These inks read better on black than on white, so mixing a pick toward
  // white could never reach 4.5:1 and used to return pure white instead.
  for (const ink of ["#777777", "#888888", "#999999"]) {
    for (const preset of OWN_BUBBLE_PRESETS) {
      if (!preset.hex) continue
      const fill = convergeOwnBubbleFill(preset.hex, ink)
      assert.ok(contrast(ink, fill) >= 4.5, `${preset.id} under ${ink} gave ${fill}`)
      assert.notEqual(fill, "#ffffff", `${preset.id} under ${ink}`)
    }
  }
})

test("no pick and unreadable picks keep the theme fallback", () => {
  assert.equal(ownBubbleFill(null, INKS[0], "#ecf0f5"), "#ecf0f5")
  assert.equal(ownBubbleFill("blue", INKS[0], "#ecf0f5"), "#ecf0f5")
  assert.equal(normalizeOwnBubbleColor(" #7AA2F7 "), "#7aa2f7")
  assert.equal(normalizeOwnBubbleColor(42), null)
})

test("presets match by hex and Default is the null pick", () => {
  assert.equal(ownBubblePresetFor(null)?.id, "default")
  assert.equal(ownBubblePresetFor("#ff79c6")?.label, "Pink")
  assert.equal(ownBubblePresetFor("#0169cc"), undefined)
})
