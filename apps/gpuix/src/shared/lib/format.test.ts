import { expect, test } from "bun:test"
import { duration, hasOutputText, outputText, tokens, usd } from "./format.ts"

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

test("a zero cost reads as zero, not as a fraction of a cent", () => {
  expect(usd(0)).toBe("$0.00")
  expect(usd(0.004)).toBe("<$0.01")
  expect(usd(0.01)).toBe("$0.01")
  expect(usd(12.5)).toBe("$12.50")
})

test("a sub-second duration reads as its tenths, not a full second", () => {
  expect(duration(0)).toBe("0.1s")
  expect(duration(100)).toBe("0.1s")
  expect(duration(400)).toBe("0.4s")
  expect(duration(900)).toBe("0.9s")
  expect(duration(1000)).toBe("1s")
  expect(duration(90_000)).toBe("1m 30s")
})

test("a blank tool output field does not hide later text or the stream", () => {
  expect(hasOutputText({ output: "", stdout: "hi" }, "")).toBe(true)
  expect(outputText({ output: "", stdout: "hi" }, "")).toBe("hi")
  expect(hasOutputText({ output: "  " }, "streamed")).toBe(true)
  expect(outputText("", "streamed")).toBe("streamed")
  expect(outputText({ output: "  " }, "")).toBe("")
  expect(outputText({ count: 1 }, "")).toContain('"count": 1')
})
