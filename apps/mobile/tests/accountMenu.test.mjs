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

test("a signed-in duplicate beats a signed-out copy of the same identity", () => {
  const rows = accountMenuRows(
    ["work", "personal"],
    [
      account("work", { status: "signed_out", identity: { email: "a@example.com" } }),
      account("personal", { identity: { email: "a@example.com" } }),
    ],
    "claude-code",
    "default",
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].instance, "personal");
  assert.equal(rows[0].disabled, false);
  // The signed-in copy also wins when it comes first.
  const flipped = accountMenuRows(
    ["personal", "work"],
    [
      account("personal", { identity: { email: "a@example.com" } }),
      account("work", { status: "signed_out", identity: { email: "a@example.com" } }),
    ],
    "claude-code",
    "default",
  );
  assert.equal(flipped.length, 1);
  assert.equal(flipped[0].instance, "personal");
  assert.equal(flipped[0].disabled, false);
});

test("blank identity fields read as absent, never as a blank row", () => {
  const rows = accountMenuRows(
    ["work"],
    [account("work", { name: "Work", identity: { email: "  ", plan: " " } })],
    "claude-code",
    "default",
  );
  assert.equal(rows[0].title, "Work");
  assert.equal(rows[0].subtitle, undefined);
  // A blank key does not hide the email identity two instances share.
  const deduped = accountMenuRows(
    ["work", "personal"],
    [
      account("work", { key: " ", identity: { email: "a@example.com" } }),
      account("personal", { key: "", identity: { email: "A@example.com" } }),
    ],
    "claude-code",
    "default",
  );
  assert.equal(deduped.length, 1);
});
