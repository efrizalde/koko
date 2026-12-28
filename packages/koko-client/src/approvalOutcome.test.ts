import { expect, test } from "bun:test";
import { approvalEndKind, approvalEndLabel, stripFixedDenial } from "./approvalOutcome.ts";

test("a card nobody answered keeps its cause, never a decline", () => {
  expect(approvalEndKind({ decision: "deny", reason: "timed out" })).toBe("timed_out");
  expect(approvalEndLabel({ decision: "deny", reason: "timed out" })).toBe("Timed out waiting to approve");
  expect(approvalEndKind({ decision: "deny", reason: "turn ended" })).toBe("turn_ended");
  expect(approvalEndKind({ decision: "deny", reason: "daemon restarted" })).toBe("daemon_restarted");
  expect(approvalEndKind({ decision: "deny", reason: "withdrawn by provider" })).toBe("withdrawn");
  expect(approvalEndKind({ decision: "deny", reason: "no active turn" })).toBe("unavailable");
});

test("an explicit decline and an approval have no end kind", () => {
  expect(approvalEndKind({ decision: "deny" })).toBeNull();
  expect(approvalEndKind({ decision: "deny", reason: "use rg instead" })).toBeNull();
  expect(approvalEndKind({ decision: "allow_once" })).toBeNull();
  expect(approvalEndKind(null)).toBeNull();
  expect(approvalEndLabel({ decision: "deny", reason: "use rg instead" })).toBeNull();
  // A note naming an Object.prototype member is still the user's decline.
  for (const reason of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
    expect(approvalEndKind({ decision: "deny", reason })).toBeNull();
    expect(approvalEndLabel({ decision: "deny", reason })).toBeNull();
  }
});

test("the fixed denial sentence is stripped, the user's words stay", () => {
  expect(stripFixedDenial("The user declined this action.")).toBe("");
  expect(stripFixedDenial("The user declined. Use rg instead")).toBe("Use rg instead");
  expect(stripFixedDenial("use rg instead")).toBe("use rg instead");
});
