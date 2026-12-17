import assert from "node:assert/strict";
import test from "node:test";
import { accountMenuRows } from "../src/state/accountMenu.ts";

const account = (instance, patch = {}) => ({
  provider: { kind: "claude-code", instance },
  name: instance,
  status: "signed_in",
  is_default: false,
  projects: [],
  managed: true,
  can_sign_out: true,
  ...patch,
});

test("identity shows where known, instance label where not", () => {
  const rows = accountMenuRows(
    ["default", "work"],
    [account("work", { name: "Work", identity: { email: "a@example.com", plan: "Max" } })],
    "claude-code",
    "default",
    true,
  );
  assert.equal(rows[0].title, "CLI account");
  assert.equal(rows[1].title, "a@example.com");
  assert.match(rows[1].subtitle, /Work · Max/);
});

test("signed-out accounts are marked and unchoosable", () => {
  const rows = accountMenuRows(["work"], [account("work", { status: "signed_out" })], "claude-code", "default");
  assert.equal(rows[0].disabled, true);
  assert.match(rows[0].subtitle, /Signed out/);
});

test("one identity under two instances is one row, keeping the thread's instance", () => {
  const rows = accountMenuRows(
    ["work", "personal"],
    [
      account("work", { identity: { email: "a@example.com" } }),
      account("personal", { identity: { email: "A@example.com" } }),
    ],
    "claude-code",
    "personal",
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].instance, "personal");
});
