import test from "node:test";
import assert from "node:assert/strict";
import { applyEvent, emptyThreadState, groupTurns, seedFromGet } from "../src/transcript.ts";

const link = { owner: "acme", repo: "app", number: 42, url: "https://github.com/acme/app/pull/42", reason: "created" };
const started = (seq, turn) => ({ seq, thread_id: "t", turn_id: turn, at: "2026-11-29T00:00:00Z", kind: "turn_started", message_id: `m${seq}`, message: { parts: [{ type: "text", text: "hi" }] } });
const linked = (seq, turn) => ({ seq, thread_id: "t", turn_id: turn, at: "2026-11-29T00:00:05Z", kind: "pull_request_linked", link });

test("a pull request card stays with its turn, once, and keeps its row key across a reload", () => {
  let state = emptyThreadState();
  // The first turn's detection finished after the next turn began, and a reconnect replays it.
  for (const event of [started(1, "one"), started(2, "two"), linked(3, "one"), linked(3, "one")]) state = applyEvent(state, event);
  const groups = groupTurns(state.blocks);
  assert.deepEqual(groups.map((group) => [group.turnId, group.pulls?.map((block) => block.link.number) ?? []]), [["one", [42]], ["two", []]]);
  assert.equal(groups[0].work.some((block) => block.kind === "pull_request"), false, "the card is not a work row");

  const thread = { id: "t", project_id: "p", title: "", provider: { kind: "claude-code" }, permission_mode: "supervised", status: "idle", cwd: "/c", pinned: false, created_at: "", updated_at: "", last_seq: 3 };
  const seeded = seedFromGet({ thread, transcript: [{ role: "pull_request_linked", turn_id: "one", seq: 3, link, at: "2026-11-29T00:00:05Z" }], pending_approvals: [] });
  const card = seeded.blocks.find((block) => block.kind === "pull_request");
  assert.equal(card?.turnId, "one");
  assert.equal(card?.id, groups[0].pulls[0].id);
});
