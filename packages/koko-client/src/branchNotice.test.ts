import { expect, test } from "bun:test";
import { branchMismatch, branchNoticeText, type BranchNoticeThread } from "./branchNotice.ts";

const settled: BranchNoticeThread = { status: "idle", worktree: null, members: [], branch: "feat/reading-position" };

test("a settled local thread on another branch shows the mismatch", () => {
  const mismatch = branchMismatch(settled, "main");
  expect(mismatch).toEqual({ threadBranch: "feat/reading-position", currentBranch: "main" });
  expect(branchNoticeText(mismatch!)).toBe(
    "This thread last ran on feat/reading-position → now on main. Sending resumes it on main.",
  );
  expect(branchMismatch({ ...settled, status: "failed" }, "main")).not.toBeNull();
});

test("matching branches show nothing", () => {
  expect(branchMismatch(settled, "feat/reading-position")).toBeNull();
});

test("a worktree thread shows nothing", () => {
  expect(branchMismatch({ ...settled, worktree: { path: "/tmp/wt", branch: "koko/abc" } }, "main")).toBeNull();
});

test("a remote thread shows nothing", () => {
  expect(branchMismatch(settled, "main", true)).toBeNull();
});

test("running, archived, group, unrecorded, and unknown-branch threads show nothing", () => {
  expect(branchMismatch({ ...settled, status: "running" }, "main")).toBeNull();
  expect(branchMismatch({ ...settled, status: "awaiting-approval" }, "main")).toBeNull();
  expect(branchMismatch({ ...settled, status: "archived" }, "main")).toBeNull();
  expect(branchMismatch({ ...settled, members: [{ path: "/repo" } as never] }, "main")).toBeNull();
  expect(branchMismatch({ ...settled, branch: null }, "main")).toBeNull();
  expect(branchMismatch({ ...settled, branch: undefined }, "main")).toBeNull();
  expect(branchMismatch(settled, null)).toBeNull();
  expect(branchMismatch(settled, undefined)).toBeNull();
  expect(branchMismatch(null, "main")).toBeNull();
});
