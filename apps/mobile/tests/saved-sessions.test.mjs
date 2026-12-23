import assert from "node:assert/strict";
import test from "node:test";
import {
  appendSavedSessionsPage,
  savedSessionsCursor,
  visibleSavedSessions,
} from "../src/state/savedSessionsModel.ts";

const list = {
  scope: "mac:claude-code",
  query: "fix",
  sessions: [{ id: "one" }],
  cursor: "next",
};

test("rows clear at once when the machine or agent scope changes", () => {
  assert.deepEqual(visibleSavedSessions(list, "win:claude-code"), []);
  assert.deepEqual(visibleSavedSessions(list, "mac:codex"), []);
  assert.equal(savedSessionsCursor(list, "win:claude-code", "fix"), null);
});

test("typing in the same scope keeps rows but hides the old query cursor", () => {
  assert.deepEqual(visibleSavedSessions(list, "mac:claude-code"), [{ id: "one" }]);
  assert.equal(savedSessionsCursor(list, "mac:claude-code", "fix login"), null);
  assert.equal(savedSessionsCursor(list, "mac:claude-code", "fix"), "next");
});

test("a late page from another scope or query never appends", () => {
  assert.equal(
    appendSavedSessionsPage(list, "win:claude-code", "fix", [{ id: "stale" }], "stale-next"),
    list,
  );
  assert.equal(
    appendSavedSessionsPage(list, "mac:claude-code", "other", [{ id: "stale" }], "stale-next"),
    list,
  );
  assert.deepEqual(
    appendSavedSessionsPage(list, "mac:claude-code", "fix", [{ id: "two" }], null),
    { ...list, sessions: [{ id: "one" }, { id: "two" }], cursor: null },
  );
});
