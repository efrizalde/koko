import test from "node:test";
import assert from "node:assert/strict";
import { folderSharedWithRunningThread, rewindOutcomeText } from "../src/rewind.ts";
import { discardedTurnIds, rewoundTurnIds } from "../src/transcript.ts";

const thread = (id, cwd, status) => ({ id, cwd, status });

test("a running thread in the same folder blocks a file restore offer", () => {
  const mine = thread("a", "/work/app", "idle");
  assert.equal(folderSharedWithRunningThread([mine, thread("b", "/work/app", "running")], mine), true);
  assert.equal(folderSharedWithRunningThread([mine, thread("b", "/work/app", "awaiting-approval")], mine), true);
});

test("idle threads and other folders do not block", () => {
  const mine = thread("a", "/work/app", "idle");
  assert.equal(folderSharedWithRunningThread([mine, thread("b", "/work/app", "idle")], mine), false);
  assert.equal(folderSharedWithRunningThread([mine, thread("b", "/work/other", "running")], mine), false);
  assert.equal(folderSharedWithRunningThread([mine], mine), false);
});

test("outcome text names files and conversation honestly", () => {
  assert.equal(
    rewindOutcomeText(true, "forked"),
    "Files restored to before this message. Later messages left the conversation.",
  );
  assert.equal(
    rewindOutcomeText(false, "fresh-session"),
    "Files kept as they are. The next reply starts a fresh session with the kept history.",
  );
  assert.equal(
    rewindOutcomeText(false, "unchanged"),
    "Files kept as they are. The agent's session still holds the rewound turns.",
  );
});

const user = (turnId, seq) => ({ kind: "user", id: `u:${turnId}`, turnId, at: "", seq, message: { parts: [] } });
const reverted = (turnId, seq, filesRestored) => ({
  kind: "reverted",
  id: `revert:${seq}`,
  turnId,
  at: "",
  seq,
  commit: "c",
  filesRestored,
  conversation: "forked",
});

test("a conversation-only rewind rewinds turns without discarding their files", () => {
  const blocks = [user("t1", 1), user("t2", 2), reverted("t2", 3, false)];
  assert.deepEqual([...rewoundTurnIds(blocks)], ["t2"]);
  assert.deepEqual([...discardedTurnIds(blocks)], []);
});

test("a file-restoring rewind discards the target and later turns that already ran", () => {
  const blocks = [user("t1", 1), user("t2", 2), reverted("t1", 3, true), user("t3", 4)];
  assert.deepEqual([...discardedTurnIds(blocks)].sort(), ["t1", "t2"]);
  assert.deepEqual([...rewoundTurnIds(blocks)].sort(), ["t1", "t2"]);
});
