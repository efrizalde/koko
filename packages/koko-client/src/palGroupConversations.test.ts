import assert from "node:assert/strict";
import { test } from "node:test";
import type { PalGroup, PalGroupPlan } from "./types.ts";
import {
  addAttachments,
  attachmentProblem,
  fileSize,
  isImageAttachment,
  keepTalkingLine,
  planActionLabel,
  planActions,
  planStatusLine,
  stepStatusLabel,
} from "./palGroupConversations.ts";

const plan = (patch: Partial<PalGroupPlan> = {}): PalGroupPlan => ({
  id: "plan",
  group_id: "g",
  organizer_pal_id: "p1",
  request_seq: 3,
  status: "proposed",
  steps: [
    { pal_id: "p1", task: "research", status: "pending" },
    { pal_id: "p2", task: "write", status: "pending" },
  ],
  created_at: "2026-12-19T00:00:00Z",
  updated_at: "2026-12-19T00:00:00Z",
  ...patch,
});

const names: Record<string, string> = { p1: "Mira", p2: "Nova" };
const nameOf = (id: string) => names[id] ?? "A Pal";

test("a plan offers the actions its state allows", () => {
  assert.deepEqual(planActions(null), []);
  assert.deepEqual(planActions(plan()), ["start", "dismiss"]);
  assert.deepEqual(planActions(plan({ status: "running", current_step: 0 })), ["stop"]);
  const done0 = [{ pal_id: "p1", task: "research", status: "done" as const }, { pal_id: "p2", task: "write" }];
  assert.deepEqual(planActions(plan({ status: "waiting", current_step: 0, steps: done0 })), ["continue", "dismiss"]);
  const failed0 = [{ pal_id: "p1", task: "research", status: "failed" as const }, { pal_id: "p2", task: "write" }];
  assert.deepEqual(planActions(plan({ status: "waiting", current_step: 0, steps: failed0 })), ["retry", "dismiss"]);
  assert.deepEqual(planActions(plan({ status: "done" })), []);
  assert.deepEqual(planActions(plan({ status: "cancelled" })), []);
  assert.equal(planActionLabel("continue"), "Next step");
});

test("the status line names who works on which step", () => {
  assert.equal(planStatusLine(plan(), nameOf), "Mira proposed 2 steps. Start it, or reply to change it.");
  assert.equal(planStatusLine(plan({ status: "running", current_step: 1 }), nameOf), "Step 2 of 2: Nova is working.");
  const failed = [{ pal_id: "p1", task: "a", status: "failed" as const }];
  assert.match(planStatusLine(plan({ status: "waiting", current_step: 0, steps: failed }), nameOf), /^Step 1 didn't finish\./);
  assert.equal(planStatusLine(plan({ status: "done" }), nameOf), "Every step is done.");
  assert.equal(stepStatusLabel(undefined), "Up next");
  assert.equal(stepStatusLabel("failed"), "Didn't finish");
});

test("keep talking shows only on a round the Pals added", () => {
  const group = (auto?: number): PalGroup => ({
    id: "g",
    name: "Team",
    members: [],
    created_at: "",
    updated_at: "",
    round: { id: "r", responders: [], speaking: [], posted: 0, started_at: "", auto_round: auto },
  });
  assert.equal(keepTalkingLine(group()), null);
  assert.equal(keepTalkingLine(group(0)), null);
  assert.equal(keepTalkingLine(group(2)), "Keep talking: round 2 of 3");
  assert.equal(keepTalkingLine(null), null);
});

test("attachments are checked, sized and added once", () => {
  assert.equal(attachmentProblem(20), null);
  assert.equal(attachmentProblem(21), "Attach up to 20 files to one message");
  assert.equal(fileSize(820), "820 B");
  assert.equal(fileSize(14 * 1024), "14 KB");
  assert.equal(fileSize(3.2 * 1024 * 1024), "3.2 MB");
  assert.equal(fileSize(1024 * 1024 - 513), "1023 KB");
  assert.equal(fileSize(1024 * 1024 - 512), "1.0 MB");
  assert.equal(fileSize(1024 * 1024 - 1), "1.0 MB");
  const a = { asset_id: "a", name: "a.png", media_type: "image/png", size: 1 };
  const b = { asset_id: "b", name: "b.pdf", media_type: "application/pdf", size: 2 };
  assert.deepEqual(addAttachments([a], [b, a]), [a, b]);
  assert.ok(isImageAttachment(a));
  assert.ok(!isImageAttachment(b));
});
