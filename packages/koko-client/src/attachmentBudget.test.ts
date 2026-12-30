import { expect, test } from "bun:test";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_BYTES_PER_MESSAGE,
  MAX_ATTACHMENT_FILE_BYTES,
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

test("#53: one file over the upload limit is refused before upload, with the path to take instead", () => {
  const empty = { count: 0, bytes: 0 };
  expect(checkBudget(empty, { count: 1, bytes: MAX_ATTACHMENT_FILE_BYTES })).toEqual({ ok: true });
  const verdict = checkBudget(empty, { count: 1, bytes: MAX_ATTACHMENT_FILE_BYTES + 1 });
  expect(verdict.ok).toBe(false);
  if (!verdict.ok) {
    expect(verdict.reason).toBe("One file can be at most 50 MB. For a bigger file, give the agent its path on the computer this chat runs on.");
    expect(verdict.reason).not.toMatch(/—|--/);
  }
  // The per-file refusal comes first, so a 60 MB file in a near-empty draft names the file limit, not the message total.
  const big = checkBudget({ count: 1, bytes: 50 * 1024 * 1024 }, { count: 1, bytes: 60 * 1024 * 1024 });
  if (!big.ok) expect(big.reason).toContain("One file");
});

test("the label shows count and size against the budget", () => {
  expect(budgetLabel({ count: 3, bytes: 12 * 1024 * 1024 })).toBe("3/20 · 12 MB/100 MB");
  expect(formatBudgetBytes(512)).toBe("512 B");
  expect(formatBudgetBytes(48 * 1024)).toBe("48 KB");
  expect(formatBudgetBytes(1023 * 1024)).toBe("1023 KB");
  expect(formatBudgetBytes(1023.6 * 1024)).toBe("1.0 MB");
  expect(formatBudgetBytes(1024 * 1024 - 1)).toBe("1.0 MB");
  expect(formatBudgetBytes(1.5 * 1024 * 1024)).toBe("1.5 MB");
  expect(formatBudgetBytes(1024 * 1024 - 513)).toBe("1023 KB");
  expect(formatBudgetBytes(1024 * 1024 - 512)).toBe("1.0 MB");
  expect(formatBudgetBytes(1023 * 1024)).toBe("1023 KB");
  expect(formatBudgetBytes(1024 * 1024 - 1)).toBe("1.0 MB");
});

import {
  MAX_QUEUED_ATTACHMENT_BYTES,
  distinctAttachmentBytes,
  exceedsQueuedAttachmentLimit,
  isQueuedAttachmentRefusal,
} from "./attachmentBudget.ts";

test("queued bytes count each distinct attachment once, at the limit boundary", () => {
  const half = MAX_QUEUED_ATTACHMENT_BYTES / 2;
  const parts = [
    { type: "text", text: "look" },
    { type: "attachment", asset_id: "a", size: half },
    { type: "attachment", asset_id: "b", size: half },
    { type: "attachment", asset_id: "a", size: half },
  ];
  expect(distinctAttachmentBytes(parts)).toBe(MAX_QUEUED_ATTACHMENT_BYTES);
  expect(exceedsQueuedAttachmentLimit(parts)).toBe(false);
  expect(exceedsQueuedAttachmentLimit([...parts, { type: "attachment", asset_id: "c", size: 1 }])).toBe(true);
  expect(exceedsQueuedAttachmentLimit([{ type: "text", text: "no files" }])).toBe(false);
});

test("only the queued-attachment refusal is held, by problem or by sentence", () => {
  const problem = { data: { problem: { kind: "invalid_input", subject: "attachments", title: "Too many attachments to queue" } } };
  expect(isQueuedAttachmentRefusal(problem)).toBe(true);
  expect(isQueuedAttachmentRefusal(new Error("The attachments of this message total 70 MB; a message queued for an away machine can carry up to 50 MB."))).toBe(true);
  expect(isQueuedAttachmentRefusal(new Error("disk full"))).toBe(false);
  expect(isQueuedAttachmentRefusal({ data: { problem: { kind: "invalid_input", subject: "attachments", title: "An attachment didn't upload" } } })).toBe(false);
  expect(isQueuedAttachmentRefusal(null)).toBe(false);
});
