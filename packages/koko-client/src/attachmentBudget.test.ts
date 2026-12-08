import { expect, test } from "bun:test";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_BYTES_PER_MESSAGE,
  budgetLabel,
  budgetUsage,
  checkBudget,
  formatBudgetBytes,
} from "./attachmentBudget.ts";

test("usage counts attachments and their sizes", () => {
  expect(budgetUsage([{ size: 10 }, { size: 32 }, {}])).toEqual({ count: 3, bytes: 42 });
  expect(budgetUsage([])).toEqual({ count: 0, bytes: 0 });
});

test("the count limit refuses with its reason, at the boundary", () => {
  const full = { count: MAX_ATTACHMENTS_PER_MESSAGE, bytes: 0 };
  expect(checkBudget(full, { count: 1, bytes: 1 }).ok).toBe(false);
  expect(checkBudget({ count: MAX_ATTACHMENTS_PER_MESSAGE - 1, bytes: 0 }, { count: 1, bytes: 1 })).toEqual({ ok: true });
  const verdict = checkBudget(full, { count: 1, bytes: 1 });
  if (!verdict.ok) expect(verdict.reason).toContain(String(MAX_ATTACHMENTS_PER_MESSAGE));
});

test("the size limit refuses with its reason, at the boundary", () => {
  const near = { count: 1, bytes: MAX_ATTACHMENT_BYTES_PER_MESSAGE - 10 };
  expect(checkBudget(near, { count: 1, bytes: 10 })).toEqual({ ok: true });
  const verdict = checkBudget(near, { count: 1, bytes: 11 });
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) expect(verdict.reason).toContain("100 MB");
});

test("the label shows count and size against the budget", () => {
  expect(budgetLabel({ count: 3, bytes: 12 * 1024 * 1024 })).toBe("3/20 · 12 MB/100 MB");
  expect(formatBudgetBytes(512)).toBe("512 B");
  expect(formatBudgetBytes(48 * 1024)).toBe("48 KB");
  expect(formatBudgetBytes(1.5 * 1024 * 1024)).toBe("1.5 MB");
});
