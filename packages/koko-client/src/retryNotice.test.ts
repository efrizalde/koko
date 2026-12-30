import { expect, test } from "bun:test";
import { isRetryNotice, retryNoticeText, retryRemainingMs, type RetryNoticeBlock } from "./retryNotice.ts";

const at = "2026-12-19T12:00:00.000Z";
const start = Date.parse(at);
const claude = (delayMs: number): RetryNoticeBlock => ({
  text: "Claude Code's request was rate limited. Retrying in 13 s (attempt 3 of 10).",
  at,
  data: { kind: "provider_retry", key: "rate_limit", api_retry: { attempt: 3, max_retries: 10, retry_delay_ms: delayMs } },
});

test("a reported wait counts down each second, then reads retrying now", () => {
  const block = claude(12_400);
  expect(retryNoticeText(block, start, true)).toContain("Retrying in 13 s (attempt 3 of 10).");
  expect(retryNoticeText(block, start + 5_000, true)).toContain("Retrying in 8 s (attempt 3 of 10).");
  expect(retryNoticeText(block, start + 12_400, true)).toContain("Retrying now (attempt 3 of 10).");
  expect(retryRemainingMs(block, start + 12_400, true)).toBe(0);
});

test("the countdown stops with the turn and settled history keeps its words", () => {
  const block = claude(12_400);
  expect(retryRemainingMs(block, start + 5_000, false)).toBeNull();
  expect(retryNoticeText(block, start + 60_000, false)).toBe(block.text);
});

test("clock skew clamps to the reported delay and an absurd delay never counts down", () => {
  expect(retryRemainingMs(claude(12_400), start - 60_000, true)).toBe(12_400);
  expect(retryRemainingMs(claude(999_999_999), start, true)).toBeNull();
  expect(retryNoticeText(claude(999_999_999), start, true)).toBe(claude(999_999_999).text);
});

test("a retry with no reported time or reason looks exactly as today", () => {
  const bare: RetryNoticeBlock = { text: "retrying (provider error)", at, data: { kind: "provider_retry", key: "x" } };
  expect(retryNoticeText(bare, start + 5_000, true)).toBe("retrying (provider error)");
  const plain: RetryNoticeBlock = { text: "compacting context", at, data: null };
  expect(isRetryNotice(plain.data)).toBe(false);
});

test("the reason is one clipped line", () => {
  const block: RetryNoticeBlock = {
    text: `retrying (${"overloaded ".repeat(40)})\nsecond line with detail`,
    at,
    data: { kind: "provider_retry", key: "overloaded" },
  };
  const shown = retryNoticeText(block, start, true);
  expect(shown).not.toContain("\n");
  expect(shown.length).toBeLessThanOrEqual(180);
  expect(shown.endsWith("…")).toBe(true);
});

test("a Pi retry counts down from its stated wait and keeps the attempt", () => {
  const block: RetryNoticeBlock = {
    text: "Retrying in 13 s (attempt 2 of 5): 529 overloaded",
    at,
    data: { kind: "provider_retry", key: "529 overloaded", retry: { attempt: 2, max_retries: 5, retry_delay_ms: 12_400 } },
  };
  expect(retryNoticeText(block, start, true)).toBe("Retrying in 13 s (attempt 2 of 5): 529 overloaded");
  expect(retryNoticeText(block, start + 5_000, true)).toBe("Retrying in 8 s (attempt 2 of 5): 529 overloaded");
  expect(retryNoticeText(block, start + 12_400, true)).toBe("Retrying now (attempt 2 of 5): 529 overloaded");
  expect(retryNoticeText(block, start + 60_000, false)).toBe(block.text);
});

test("a delay without a stated wait gains one, with its attempt", () => {
  const block: RetryNoticeBlock = {
    text: "Temporary network block.",
    at,
    data: { kind: "provider_retry", key: "network", retry: { attempt: 1, max_retries: 3, retry_delay_ms: 30_000 } },
  };
  expect(retryNoticeText(block, start + 10_000, true)).toBe("Temporary network block. Retrying in 20 s (attempt 1 of 3).");
});

test("an OpenCode retry counts down to now, attempt and reason kept", () => {
  const block: RetryNoticeBlock = {
    text: "Retrying in 13 s (attempt 2): 429 rate limited",
    at,
    data: { kind: "provider_retry", key: "429 rate limited", retry: { attempt: 2, retry_delay_ms: 12_400 } },
  };
  expect(retryNoticeText(block, start, true)).toBe("Retrying in 13 s (attempt 2): 429 rate limited");
  expect(retryNoticeText(block, start + 5_000, true)).toBe("Retrying in 8 s (attempt 2): 429 rate limited");
  expect(retryNoticeText(block, start + 12_400, true)).toBe("Retrying now (attempt 2): 429 rate limited");
  expect(retryNoticeText(block, start + 60_000, true)).toBe("Retrying now (attempt 2): 429 rate limited");
});

test("clipping the reason never splits a character at the cut", () => {
  const woman = "\u{1F469}\u200D\u{1F4BB}";
  const block: RetryNoticeBlock = {
    text: `${"a".repeat(178)}${woman}${"b".repeat(20)}`,
    at,
    data: { kind: "provider_retry", key: "overloaded" },
  };
  expect(retryNoticeText(block, start, true)).toBe(`${"a".repeat(178)}${woman}\u2026`);
  const accented: RetryNoticeBlock = {
    text: `${"a".repeat(178)}e\u0301${"b".repeat(20)}`,
    at,
    data: { kind: "provider_retry", key: "overloaded" },
  };
  expect(retryNoticeText(accented, start, true)).toBe(`${"a".repeat(178)}e\u0301\u2026`);
});

test("a wait just under a minute reads in minutes, not 60 seconds", () => {
  expect(retryNoticeText(claude(59_500), start, true)).toContain("Retrying in 1 min (attempt 3 of 10).");
  expect(retryNoticeText(claude(59_000), start, true)).toContain("Retrying in 59 s (attempt 3 of 10).");
});
