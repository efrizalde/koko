import { expect, test } from "bun:test"
import {
  DEFAULT_MONOSPACE_FONT_FAMILY_STACK,
  normalizeMonospaceFontFamilyCssValue,
} from "./fontFamily.ts"

test("a quoted generic name still gets the monospace fallback stack", () => {
  expect(normalizeMonospaceFontFamilyCssValue('"monospace"')).toBe(
    `"monospace", ${DEFAULT_MONOSPACE_FONT_FAMILY_STACK}`,
  )
  expect(normalizeMonospaceFontFamilyCssValue("'serif'")).toBe(
    `'serif', ${DEFAULT_MONOSPACE_FONT_FAMILY_STACK}`,
  )
})

test("an unquoted generic name needs no fallback stack", () => {
  expect(normalizeMonospaceFontFamilyCssValue("monospace")).toBe("monospace")
  expect(normalizeMonospaceFontFamilyCssValue("JetBrains Mono, monospace")).toBe(
    '"JetBrains Mono", monospace',
  )
})
