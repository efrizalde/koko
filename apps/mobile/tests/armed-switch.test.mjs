import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseArmedSwitches,
  serializeArmedSwitches,
  staleArmedSwitchId,
} from "../src/state/armedSwitchModel.ts";

test("saved picks round trip, unreadable values read as none", () => {
  const picks = { "thread-1": "arm-1", "thread-2": "arm-2" };
  assert.deepEqual(parseArmedSwitches(serializeArmedSwitches(picks)), picks);
  assert.deepEqual(parseArmedSwitches(null), {});
  assert.deepEqual(parseArmedSwitches("not json"), {});
  assert.deepEqual(parseArmedSwitches('["arm-1"]'), {});
  assert.deepEqual(parseArmedSwitches('{"thread-1":7,"thread-2":""}'), {});
});

test("an arm saved by an earlier run lapses on reopen", () => {
  assert.equal(staleArmedSwitchId({ t: "arm-1" }, null, "t", "arm-1"), "arm-1");
  assert.equal(staleArmedSwitchId({ t: "arm-1" }, undefined, "t", "arm-1"), "arm-1");
});

test("a live arm, another client's pick, and no arm never lapse", () => {
  // Picked or read since launch: still open in this run.
  assert.equal(staleArmedSwitchId({ t: "arm-1" }, "arm-1", "t", "arm-1"), null);
  // Never saved here, so another client picked it and may still hold it open.
  assert.equal(staleArmedSwitchId({}, null, "t", "arm-1"), null);
  // A newer pick replaced the saved one while the app was gone.
  assert.equal(staleArmedSwitchId({ t: "arm-1" }, null, "t", "arm-2"), null);
  assert.equal(staleArmedSwitchId({ t: "arm-1" }, null, "t", null), null);
  assert.equal(staleArmedSwitchId({ t: "arm-1" }, null, "other", "arm-1"), null);
});
