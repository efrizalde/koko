import assert from "node:assert/strict";
import test from "node:test";
import { interactionModeLabel } from "../src/state/interactionMode.ts";

test("plan and debug turns name their mode, default turns stay unmarked", () => {
  assert.equal(interactionModeLabel("plan"), "Plan");
  assert.equal(interactionModeLabel("debug"), "Debug");
  assert.equal(interactionModeLabel("default"), null);
  assert.equal(interactionModeLabel(undefined), null);
});
