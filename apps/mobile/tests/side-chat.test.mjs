import assert from "node:assert/strict";
import test from "node:test";
import {
  isSideChat,
  mostRecentSideChat,
  nextSideChat,
  parsePendingSideChat,
  pendingOperationId,
  sideChatParent,
  sideChatRefusal,
  sideChatsOf,
} from "../src/state/sideChatModel.ts";

const thread = (id, extra = {}) => ({
  id,
  title: id,
  status: "idle",
  created_at: "2026-12-25T00:00:00Z",
  updated_at: "2026-12-25T00:00:00Z",
  ...extra,
});
const side = (id, parent, updated, extra = {}) =>
  thread(id, {
    title: `Side chat · ${parent}`,
    updated_at: updated,
    forked_from: { thread_id: parent, turn_id: "t1", title: parent, conversation: "native", environment: "local", side_chat: true },
    ...extra,
  });

test("the marker decides, with the old desktop title as fallback", () => {
  assert.equal(isSideChat(side("s", "main", "2026-12-25T01:00:00Z")), true);
  assert.equal(isSideChat(thread("plain")), false);
  const legacy = side("old", "main", "2026-12-25T01:00:00Z");
  delete legacy.forked_from.side_chat;
  assert.equal(isSideChat(legacy), true);
  const promoted = side("p", "main", "2026-12-25T01:00:00Z");
  promoted.forked_from.side_chat = false;
  assert.equal(isSideChat(promoted), false);
  assert.equal(sideChatParent(side("s", "main", "2026-12-25T01:00:00Z")), "main");
  assert.equal(sideChatParent(thread("main")), null);
});

test("most recent wins, archived and other parents stay out", () => {
  const chats = [
    side("older", "main", "2026-12-25T01:00:00Z"),
    side("newer", "main", "2026-12-25T02:00:00Z"),
    side("gone", "main", "2026-12-25T03:00:00Z", { status: "archived" }),
    side("other", "elsewhere", "2026-12-25T04:00:00Z"),
    thread("main"),
  ];
  assert.deepEqual(sideChatsOf(chats, "main").map((t) => t.id), ["newer", "older"]);
  assert.equal(mostRecentSideChat(chats, "main").id, "newer");
  assert.equal(mostRecentSideChat(chats, "none"), null);
});

test("switching cycles through siblings and wraps", () => {
  const chats = [side("a", "main", "2026-12-25T02:00:00Z"), side("b", "main", "2026-12-25T01:00:00Z")];
  assert.equal(nextSideChat(chats, "main", "a").id, "b");
  assert.equal(nextSideChat(chats, "main", "b").id, "a");
  assert.equal(nextSideChat(chats.slice(0, 1), "main", "a"), null);
});

test("a side chat cannot start from a helper, archived, or side thread", () => {
  assert.equal(sideChatRefusal(thread("main")), null);
  assert.match(sideChatRefusal(thread("h", { subagent: {} })), /active conversation/);
  assert.match(sideChatRefusal(thread("h", { status: "archived" })), /active conversation/);
  assert.match(sideChatRefusal(side("s", "main", "2026-12-25T01:00:00Z")), /bar above the composer/);
});

test("a restart retry reuses the saved operation for the same parent only", () => {
  const pending = parsePendingSideChat(JSON.stringify({ parentId: "main", operationId: "op-1" }));
  assert.equal(pendingOperationId(pending, "main", "op-2"), "op-1");
  assert.equal(pendingOperationId(pending, "other", "op-2"), "op-2");
  assert.equal(pendingOperationId(null, "main", "op-2"), "op-2");
  assert.equal(parsePendingSideChat("not json"), null);
  assert.equal(parsePendingSideChat(null), null);
  assert.equal(parsePendingSideChat(JSON.stringify({ parentId: "main" })), null);
});
