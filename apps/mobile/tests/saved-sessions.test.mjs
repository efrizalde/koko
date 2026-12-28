import assert from "node:assert/strict";
import test from "node:test";
import {
  appendSavedSessionsPage,
  savedSessionsCursor,
  savedSessionsShowsEmpty,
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

test("a failed scope switch shows the error alone, never the empty state", () => {
  // Rows from the old scope clear, the new scope load fails: no rows and a
  // scoped error, so the empty state stays hidden under the error banner.
  const visible = visibleSavedSessions(list, "win:claude-code");
  assert.equal(savedSessionsShowsEmpty(visible.length, "Could not load your sessions"), false);
  // A load that answered with no rows still gets the empty state.
  assert.equal(savedSessionsShowsEmpty(0, ""), true);
  // A same-scope search failure keeps its rows with the banner, no empty state.
  assert.equal(savedSessionsShowsEmpty(visibleSavedSessions(list, "mac:claude-code").length, "Could not load your sessions"), false);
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

test("an overlapping page never shows a session twice", () => {
  assert.deepEqual(
    appendSavedSessionsPage(
      list,
      "mac:claude-code",
      "fix",
      [{ id: "one" }, { id: "two" }, { id: "two" }, { id: "three" }],
      "later",
    ),
    {
      ...list,
      sessions: [{ id: "one" }, { id: "two" }, { id: "three" }],
      cursor: "later",
    },
  );
});

test("a cursor that comes back unchanged ends paging", () => {
  assert.deepEqual(
    appendSavedSessionsPage(list, "mac:claude-code", "fix", [{ id: "two" }], "next"),
    { ...list, sessions: [{ id: "one" }, { id: "two" }], cursor: null },
  );
});
