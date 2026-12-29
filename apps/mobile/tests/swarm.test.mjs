import assert from "node:assert/strict";
import test from "node:test";
import {
  computeConstellationLayout,
  deriveSwarmEdges,
  deriveWorkstreamProgress,
  filterSwarmMessages,
  formatAttentionKind,
  formatSwarmSteerPrompt,
  parseSwarmBoardCommand,
  pluralizeSwarmUnit,
  sortSwarmMembers,
  supportsThreadSwarm,
  swarmChipLabel,
  swarmHasWorking,
  swarmMemberCounts,
  swarmStatusSummary,
} from "../../../packages/koko-client/src/swarm.ts";

test("mobile swarm helpers parse /swarm board strictly and leave prompts alone", () => {
  assert.equal(parseSwarmBoardCommand("/swarm board"), true);
  assert.equal(parseSwarmBoardCommand(" /swarm   BOARD "), true);
  assert.equal(parseSwarmBoardCommand("/swarm run audit"), false);
  assert.equal(parseSwarmBoardCommand("/swarm"), false);
});

test("mobile swarm helpers summarize members, status, and attention", () => {
  const swarm = {
    id: "sw-1",
    title: "Refactor",
    provider: "antigravity",
    members: [
      { name: "coord", role: "coordinator", conversation_id: "c0", status: "waiting" },
      { name: "ui", role: "worker", conversation_id: "c1", status: "working" },
      { name: "old", role: "worker", conversation_id: "c2", status: "killed" },
    ],
    attention: [{ id: "a1", kind: "quota", text: "Rate limited" }],
  };
  assert.equal(supportsThreadSwarm(["threads.swarm.v1"]), true);
  assert.equal(supportsThreadSwarm([]), false);
  assert.deepEqual(swarmMemberCounts(swarm), {
    total: 3,
    live: 2,
    working: 1,
    waiting: 1,
    killed: 1,
    attention: 1,
  });
  assert.equal(swarmHasWorking(swarm), true);
  assert.equal(swarmChipLabel(swarm), "Swarm · 1 working");
  assert.equal(swarmStatusSummary(swarm), "2 members · 1 working · 1 need attention · 1 stopped");
  assert.deepEqual(sortSwarmMembers(swarm.members).map((m) => m.name), ["coord", "ui", "old"]);
  assert.equal(
    filterSwarmMessages(
      [
        { seq: 1, agent: "coord", channel: "main", text: "@ui check layout", mentions: ["ui"] },
        { seq: 2, agent: "api", channel: "backend", text: "done" },
      ],
      { member: "ui" },
    ).length,
    1,
  );
  assert.equal(pluralizeSwarmUnit(1, "post"), "1 post");
  assert.equal(formatAttentionKind("quota"), "Quota");
  const layout = computeConstellationLayout(swarm.members, 320, 180, { padX: 56, padY: 28 });
  assert.equal(layout.nodes.length, 2);
  const edges = deriveSwarmEdges(swarm, new Set(layout.nodes.map((n) => n.member.name)));
  assert.equal(edges.length, 1);
  assert.equal(deriveWorkstreamProgress({ state: "Active", owners: ["ui"] }, swarm.members).tone, "active");
  assert.equal(formatSwarmSteerPrompt("ui", "Check header spacing"), "Regarding @ui in the active swarm: Check header spacing");
});
