import assert from "node:assert/strict";
import test from "node:test";
import {
  isSideChat,
  mostRecentSideChat,
  nextSideChat,
  parsePendingSideChat,
  pendingOperationId,
  serialQueue,
  sideChatParent,
  sideChatRefusal,
  sideChatsOf,
  singleFlight,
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

test("an archived side chat can switch to its most recent live sibling", () => {
  const chats = [
    side("older", "main", "2026-12-25T01:00:00Z"),
    side("newer", "main", "2026-12-25T02:00:00Z"),
    side("gone", "main", "2026-12-25T03:00:00Z", { status: "archived" }),
  ];
  assert.equal(nextSideChat(chats, "main", "gone").id, "newer");
  assert.equal(nextSideChat(chats.slice(1), "main", "gone").id, "newer");
  assert.equal(nextSideChat([chats[2]], "main", "gone"), null);
});

test("a side chat cannot start from a helper, archived, or side thread", () => {
  assert.equal(sideChatRefusal(thread("main")), null);
  assert.match(sideChatRefusal(thread("h", { subagent: {} })), /active conversation/);
  assert.match(sideChatRefusal(thread("h", { status: "archived" })), /active conversation/);
  assert.match(sideChatRefusal(thread("i", { read_only: true })), /active conversation/);
  assert.match(sideChatRefusal(thread("h", { inbound: {} })), /active conversation/);
  assert.match(sideChatRefusal(thread("h", { moved: {} })), /active conversation/);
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
  assert.equal(parsePendingSideChat(JSON.stringify({ parentId: "main", operationId: " " })), null);
  assert.equal(parsePendingSideChat(JSON.stringify({ parentId: "", operationId: "op-1" })), null);
});

test("repeat opens for one parent join the first, then the key frees", async () => {
  const flights = new Map();
  let runs = 0;
  let release;
  const work = () => {
    runs += 1;
    return new Promise((resolve) => (release = resolve));
  };
  const first = singleFlight(flights, "main", work);
  const second = singleFlight(flights, "main", work);
  assert.equal(first, second);
  assert.equal(runs, 1);
  release();
  await first;
  assert.equal(flights.size, 0);
  await singleFlight(flights, "main", async () => (runs += 1));
  assert.equal(runs, 2);
});

test("a failed open frees its key and other parents run beside it", async () => {
  const flights = new Map();
  await assert.rejects(
    singleFlight(flights, "main", async () => {
      throw new Error("no");
    }),
    /no/,
  );
  assert.equal(flights.size, 0);
  let release;
  const held = singleFlight(flights, "main", () => new Promise((resolve) => (release = resolve)));
  let beside = false;
  await singleFlight(flights, "other", async () => (beside = true));
  assert.equal(beside, true);
  release();
  await held;
});

test("restart record work runs in order, so a clear cannot erase a newer start", async () => {
  const queue = serialQueue();
  let record = { parentId: "main", operationId: "op-1" };
  const order = [];
  // The clear reads the old record, then its delete lands late. The newer
  // start saves only after that delete, so its record survives.
  const clear = queue(async () => {
    const seen = record;
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (record?.operationId === seen.operationId) record = null;
    order.push("clear");
  });
  const claim = queue(async () => {
    record = { parentId: "other", operationId: "op-2" };
    order.push("claim");
  });
  await Promise.all([clear, claim]);
  assert.deepEqual(order, ["clear", "claim"]);
  assert.deepEqual(record, { parentId: "other", operationId: "op-2" });
});

test("a failed piece of queued work does not block the next", async () => {
  const queue = serialQueue();
  await assert.rejects(
    queue(async () => {
      throw new Error("no");
    }),
    /no/,
  );
  assert.equal(await queue(async () => "ok"), "ok");
});
