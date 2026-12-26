import { expect, test } from "bun:test";
import { findDelegationChild, launchCounts, launchState, type LineageThread } from "./delegations.ts";
import { parseDelegateResult } from "./orchestrationTools.ts";

const BRIEF = "Review the checkout flow and report every place the total can drift. ".repeat(40);

function child(status: "running" | "completed" | "failed" | "cancelled"): LineageThread {
  return {
    id: "child-1",
    title: "Review checkout",
    parent_thread_id: "parent-1",
    status: status === "running" ? "running" : "idle",
    created_at: "2026-12-26T01:00:00Z",
    updated_at: "2026-12-26T01:05:00Z",
    delegation: {
      task_id: "task-1",
      operation_id: "op-1",
      parent_thread_id: "parent-1",
      depth: 1,
      role: "review",
      workspace: "shared",
      status,
      started_at: "2026-12-26T01:00:00Z",
      completed_at: status === "running" ? null : "2026-12-26T01:05:00Z",
    },
  };
}

/** The saved result a chat echoes back: the whole brief rides in it, which is why it arrives omitted. */
function echoedResult(status: string) {
  return JSON.stringify({
    task_id: "task-1",
    thread_id: "child-1",
    title: "Review checkout",
    status,
    task: BRIEF,
    result: `Done. Brief was: ${BRIEF}`,
  });
}

test("an omitted result that echoes the brief still names the child once fetched", () => {
  const call = { complete: true, isError: false };
  // Omitted: no result, no child known yet, the row can only say Working.
  expect(parseDelegateResult(null)).toBeNull();
  expect(launchState(undefined, call, undefined, parseDelegateResult(null)?.status)).toEqual({ phase: "working", word: "Working" });

  const result = parseDelegateResult(echoedResult("completed"));
  expect(result?.threadId).toBe("child-1");
  expect(result?.status).toBe("completed");

  // The child resolves from the parent's child list, not the main thread list.
  const found = findDelegationChild([child("completed")], result, null);
  expect(found?.id).toBe("child-1");
  expect(launchState(found, call, undefined, result?.status)).toEqual({ phase: "done", word: "Done" });
  // Even before the child list lands, the fetched result's own status settles the row.
  expect(launchState(undefined, call, undefined, result?.status)).toEqual({ phase: "done", word: "Done" });
});

test("the group count follows the same rule as its rows for an omitted result", () => {
  const call = { complete: true, isError: false };
  const phases = ["completed", "failed", "cancelled"].map((status) => {
    const result = parseDelegateResult(echoedResult(status));
    return launchState(undefined, call, undefined, result?.status).phase;
  });
  expect(phases).toEqual(["done", "failed", "stopped"]);
  expect(launchCounts(phases)).toEqual({ working: 0, done: 1, failed: 1, stopped: 1 });
});

test("a failed or stopped child says so, and a running child still says Working", () => {
  const call = { complete: true, isError: false };
  expect(launchState(child("failed"), call)).toEqual({ phase: "failed", word: "Failed" });
  expect(launchState(child("cancelled"), call)).toEqual({ phase: "stopped", word: "Stopped" });
  expect(launchState(child("running"), call)).toEqual({ phase: "working", word: "Working" });
  // An inline result behaves as before: its running snapshot does not hide the finished child.
  const inline = parseDelegateResult(echoedResult("running"));
  expect(launchState(child("completed"), call, undefined, inline?.status)).toEqual({ phase: "done", word: "Done" });
});

test("a child is found by task or operation when the result names no thread", () => {
  const children = [child("completed")];
  expect(findDelegationChild(children, { threadId: "", taskId: "task-1" }, null)?.id).toBe("child-1");
  expect(findDelegationChild(children, null, "op-1")?.id).toBe("child-1");
  expect(findDelegationChild(children, null, null)).toBeUndefined();
  expect(findDelegationChild([], { threadId: "child-1", taskId: "task-1" }, "op-1")).toBeUndefined();
});
