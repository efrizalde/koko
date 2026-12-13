import { expect, test } from "bun:test";
import {
  SUBAGENT_PROMPT_CLAMP_LINES,
  USER_MESSAGE_CLAMP_LINES,
  clampHeight,
  clampLinesOverflow,
  clampOverflows,
} from "./messageClamp.ts";

const LINE = 22.75;

test("the budgets: a user's own words get more room than a machine-written prompt", () => {
  expect(USER_MESSAGE_CLAMP_LINES).toBeGreaterThan(SUBAGENT_PROMPT_CLAMP_LINES);
  expect(clampHeight(LINE, USER_MESSAGE_CLAMP_LINES)).toBe(LINE * USER_MESSAGE_CLAMP_LINES);
});

test("short and exactly-at-budget messages are whole; one line past clamps", () => {
  expect(clampOverflows(LINE * 3, LINE, USER_MESSAGE_CLAMP_LINES)).toBe(false);
  expect(clampOverflows(clampHeight(LINE, USER_MESSAGE_CLAMP_LINES), LINE, USER_MESSAGE_CLAMP_LINES)).toBe(false);
  expect(clampOverflows(clampHeight(LINE, USER_MESSAGE_CLAMP_LINES) + LINE, LINE, USER_MESSAGE_CLAMP_LINES)).toBe(true);
});

test("fractional rounding at the boundary does not invent a toggle", () => {
  const budget = clampHeight(LINE, USER_MESSAGE_CLAMP_LINES);
  // Per-line rounding measured a hair over, twelve times (observed in the real app).
  expect(clampOverflows(budget + 3, LINE, USER_MESSAGE_CLAMP_LINES)).toBe(false);
  expect(clampOverflows(budget + LINE / 2, LINE, USER_MESSAGE_CLAMP_LINES)).toBe(false);
  expect(clampOverflows(budget + LINE / 2 + 0.5, LINE, USER_MESSAGE_CLAMP_LINES)).toBe(true);
});

test("a larger font reaches the budget sooner: height, not characters, decides", () => {
  const height = LINE * USER_MESSAGE_CLAMP_LINES + LINE;
  expect(clampOverflows(height, LINE, USER_MESSAGE_CLAMP_LINES)).toBe(true);
  expect(clampOverflows(height, LINE * 2, USER_MESSAGE_CLAMP_LINES)).toBe(false);
});

test("the line-count form agrees at the boundary", () => {
  expect(clampLinesOverflow(USER_MESSAGE_CLAMP_LINES - 1, USER_MESSAGE_CLAMP_LINES)).toBe(false);
  expect(clampLinesOverflow(USER_MESSAGE_CLAMP_LINES, USER_MESSAGE_CLAMP_LINES)).toBe(false);
  expect(clampLinesOverflow(USER_MESSAGE_CLAMP_LINES + 1, USER_MESSAGE_CLAMP_LINES)).toBe(true);
});
