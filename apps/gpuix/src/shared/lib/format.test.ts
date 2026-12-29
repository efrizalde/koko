import { expect, test } from "bun:test"
import { tokens } from "./format.ts"

test("a token count that rounds up to the next unit takes that unit", () => {
  expect(tokens(999)).toBe("999")
  expect(tokens(1000)).toBe("1.0k")
  expect(tokens(9949)).toBe("9.9k")
  expect(tokens(9999)).toBe("10k")
  expect(tokens(10_000)).toBe("10k")
  expect(tokens(999_499)).toBe("999k")
  expect(tokens(999_500)).toBe("1.0M")
  expect(tokens(999_999)).toBe("1.0M")
  expect(tokens(1_000_000)).toBe("1.0M")
  expect(tokens(999_949_999)).toBe("999.9M")
  expect(tokens(999_950_000)).toBe("1.00B")
})
