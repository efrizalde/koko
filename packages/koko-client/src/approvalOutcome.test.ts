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

test("auto-blocked, released, system, and unattended endings keep their cause", () => {
  for (const reason of ["auto-blocked", "blocked by automatic review"]) {
    expect(approvalEndKind({ decision: "deny", reason })).toBe("auto_blocked");
    expect(approvalEndLabel({ decision: "deny", reason })).toBe("Blocked by automatic review:");
  }
  for (const reason of ["host released", "thread archived"]) {
    expect(approvalEndKind({ decision: "deny", reason })).toBe("released");
    expect(approvalEndLabel({ decision: "deny", reason })).toBe("Approval released:");
  }
  for (const reason of ["system abort", "system-aborted", "aborted by the system"]) {
    expect(approvalEndKind({ decision: "deny", reason })).toBe("system_aborted");
    expect(approvalEndLabel({ decision: "deny", reason })).toBe("Stopped by the system:");
  }
  const unattended =
    "Nobody is available to grant permission in this unattended scheduled run. Do not retry this, ask again, or work around it; stop and report that permission is needed.";
  expect(approvalEndKind({ decision: "deny", reason: unattended })).toBe("unavailable");
  expect(approvalEndLabel({ decision: "deny", reason: unattended })).toBe("Approval unavailable:");
  const planMode = "Plan mode: Bash is refused. This turn only inspects and proposes a plan; do not mutate, finish with the proposed plan instead.";
  expect(approvalEndKind({ decision: "deny", reason: planMode })).toBe("plan_mode");
  expect(approvalEndLabel({ decision: "deny", reason: planMode })).toBe("Refused in Plan mode:");
  // A decline note that merely mentions Plan mode stays the user's decline.
  expect(approvalEndKind({ decision: "deny", reason: "Plan mode: not now" })).toBeNull();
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
