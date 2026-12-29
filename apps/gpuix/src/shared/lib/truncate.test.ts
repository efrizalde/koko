import { expect, test } from "bun:test"
import { truncateMiddle } from "./truncate.ts"

test("a middle cut keeps a character whole at both ends", () => {
  const flag = "\u{1F1EF}\u{1F1F5}"
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"
  expect(truncateMiddle(`abcd${flag}efghijklmnop`, 11)).toBe(`abcd${flag}…lmnop`)
  expect(truncateMiddle(`abcdefghijklmnop${flag}wxyz`, 11)).toBe(`abcde…${flag}wxyz`)
  expect(truncateMiddle(`abcd${family}efghijklmnop`, 11)).toBe(`abcd${family}…lmnop`)
  expect(truncateMiddle("abcde\u0301fghijklmnop", 11)).toBe("abcde\u0301…lmnop")
})

test("plain text, short text and a tiny limit are unchanged", () => {
  expect(truncateMiddle("feat/ui-rework-branch-name", 14)).toBe("feat/ui…h-name")
  expect(truncateMiddle("short", 48)).toBe("short")
  expect(truncateMiddle("abcdefghij", 3)).toBe("a…j")
  expect(truncateMiddle("abcdefghij", 2)).toBe("abcdefghij")
})
