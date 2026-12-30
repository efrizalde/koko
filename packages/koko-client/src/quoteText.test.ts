import { expect, test } from "bun:test";
import { capFileQuoteText, MAX_QUOTE_CHARS, serializeTerminalExplain } from "./quoteText.ts";

test("a terminal selection serializes with its context and the ask", () => {
  const ask = serializeTerminalExplain(
    { cwd: "/work/app", command: "bun test", exitCode: 1 },
    "error: boom\n  at run",
  );
  expect(ask?.omittedChars).toBe(0);
  expect(ask?.text).toBe(
    [
      "Terminal output I selected:",
      "Working directory: /work/app",
      "Last recorded command in that terminal: bun test",
      "Exit code: 1",
      "",
      "> error: boom",
      ">   at run",
      "",
      "Explain this terminal output: what happened, and what I should do next.",
    ].join("\n"),
  );
});

test("missing command and exit code stay out, blank selections explain nothing", () => {
  const ask = serializeTerminalExplain({ cwd: "/work" }, "hello");
  expect(ask?.text).not.toContain("Last recorded command");
  expect(ask?.text).not.toContain("Exit code");
  expect(serializeTerminalExplain({ cwd: "/work" }, "  \n ")).toBeNull();
});

test("an oversized selection is capped and states how much was omitted", () => {
  const big = "x".repeat(MAX_QUOTE_CHARS + 500);
  const ask = serializeTerminalExplain({ cwd: "/work" }, big, big.length);
  expect(ask?.omittedChars).toBe(500);
  expect(ask?.text).toContain("Selection truncated: 500 characters omitted.");
  // A bridge that only carried part of the selection still reports the full omission.
  const partial = serializeTerminalExplain({ cwd: "/work" }, big.slice(0, 100), big.length);
  expect(partial?.omittedChars).toBe(big.length - 100);
  const one = serializeTerminalExplain({ cwd: "/work" }, "x".repeat(MAX_QUOTE_CHARS + 1));
  expect(one?.omittedChars).toBe(1);
  expect(one?.text).toContain("Selection truncated: 1 character omitted.");
});

test("a file quote cut by the character cap ends at the last kept line", () => {
  const line = "x".repeat(1000);
  const capped = capFileQuoteText([line, line, line, line, line].join("\n"), 10, 14);
  expect(capped.truncated).toBe(true);
  expect(capped.text.split("\n")).toHaveLength(4);
  expect(capped.endLine).toBe(13);
  // A cut landing exactly on a line break keeps no empty trailing line.
  const exact = capFileQuoteText(`${"x".repeat(MAX_QUOTE_CHARS)}\nlast`, 3, 4);
  expect(exact.endLine).toBe(3);
});
