import assert from "node:assert/strict";
import test from "node:test";
import { goalBarLabel, goalBarText, goalChars, goalDraftState, goalTokenEstimateLabel } from "../src/state/threadGoalModel.ts";

const goal = { text: "Ship the mobile goal slice", revision: 3, updated_at: "2026-12-21T00:00:00Z" };

test("chars count the trimmed text by code point", () => {
  assert.equal(goalChars("  ship it  "), 7);
  assert.equal(goalChars("a🎯b"), 3);
  assert.equal(goalChars("   "), 0);
});

test("save needs new, non-empty text inside the bound", () => {
  assert.deepEqual(goalDraftState(null, "  "), { chars: 0, over: false, dirty: false, canSave: false });
  assert.equal(goalDraftState(null, "Ship it").canSave, true);
  assert.equal(goalDraftState(goal, goal.text).canSave, false);
  assert.equal(goalDraftState(goal, `${goal.text} today`).canSave, true);
  const over = goalDraftState(null, "x".repeat(2001));
  assert.equal(over.over, true);
  assert.equal(over.canSave, false);
  assert.equal(goalDraftState(null, "x".repeat(2000)).canSave, true);
});

test("the bar names a paused goal first", () => {
  assert.equal(goalBarText(goal), goal.text);
  assert.equal(goalBarText({ ...goal, paused: true }), `Paused · ${goal.text}`);
  assert.equal(goalBarLabel({ ...goal, paused: true }), `Paused goal: ${goal.text}. Edit goal`);
});

test("the token estimate says 1 token for a short goal", () => {
  assert.equal(goalTokenEstimateLabel(1), "About 1 token each turn");
  assert.equal(goalTokenEstimateLabel(4), "About 1 token each turn");
  assert.equal(goalTokenEstimateLabel(5), "About 2 tokens each turn");
});
