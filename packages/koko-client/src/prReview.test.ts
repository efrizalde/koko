import { expect, test } from "bun:test";
import {
  emptyReviewDraft,
  readReviewDraft,
  restoreReviewDraft,
  type ReviewDraft,
} from "./prReview.ts";

const healthy: ReviewDraft = {
  sourceHead: "abc123",
  body: "Looks close. One thing below.",
  inline: [{ path: "src/app.ts", line: 12, side: "RIGHT", body: "Guard this." }],
  pendingInline: { path: "src/app.ts", line: 20, side: "LEFT", body: "Half written" },
  selected: ["finding-1"],
  findings: {
    "finding-1": { body: "x".repeat(70000), author: "reviewer" } as ReviewDraft["findings"][string],
  },
  threadId: "thread-1",
};

test("a missing draft opens empty with no warning", () => {
  for (const value of [null, undefined]) {
    const restored = restoreReviewDraft(value);
    expect(restored.unreadable).toBe(false);
    expect(restored.draft).toEqual(emptyReviewDraft());
  }
});

test("a fully readable draft loads exactly as stored", () => {
  const restored = restoreReviewDraft(structuredClone(healthy));
  expect(restored.unreadable).toBe(false);
  expect(restored.draft).toEqual(healthy);
  expect(readReviewDraft(structuredClone(healthy))).toEqual(healthy);
});

test("a partially readable draft keeps what restores and reports the rest", () => {
  const stored = {
    ...structuredClone(healthy),
    inline: [
      ...healthy.inline,
      { path: "src/app.ts", line: "soon", side: "RIGHT", body: "Lost anchor" },
    ],
    selected: ["finding-1", "finding-gone"],
  };
  const restored = restoreReviewDraft(stored);
  expect(restored.unreadable).toBe(true);
  expect(restored.draft.body).toBe(healthy.body);
  expect(restored.draft.inline).toEqual(healthy.inline);
  expect(restored.draft.selected).toEqual(["finding-1"]);
});

test("a stored draft that is not a draft object is unreadable, not empty", () => {
  for (const value of ["draft text", 42, ["body"], true]) {
    const restored = restoreReviewDraft(value);
    expect(restored.unreadable).toBe(true);
    expect(restored.draft).toEqual(emptyReviewDraft());
  }
});

test("values that would be dropped or cut short on save are unreadable", () => {
  const cases: unknown[] = [
    { ...healthy, body: 42 },
    { ...healthy, body: "x".repeat(65537) },
    { ...healthy, inline: "src/app.ts:12" },
    { ...healthy, pendingInline: { path: "src/app.ts", line: 0, side: "RIGHT", body: "x" } },
    { ...healthy, selected: "finding-1" },
    { ...healthy, findings: {} },
    { ...healthy, threadId: 7 },
    { ...healthy, sourceHead: "x".repeat(129) },
    { ...healthy, futureField: "written by a newer format" },
  ];
  for (const value of cases) expect(restoreReviewDraft(value).unreadable).toBe(true);
});
