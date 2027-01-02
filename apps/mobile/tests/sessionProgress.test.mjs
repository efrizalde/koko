import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import {
  applySessionProgress,
  clearSessionProgress,
  followThreadSessionProgress,
  getSessionProgress,
  setSessionProgressRouter,
} from "../src/state/sessionProgress.ts";

afterEach(() => {
  clearSessionProgress();
  setSessionProgressRouter(null);
});

const item = (patch = {}) => ({
  thread_id: "thread-1",
  turn_id: "turn-1",
  provider: "antigravity",
  phase: "waking",
  ...patch,
});

test("applies active startup, ignores mismatched finish, and clears by source", () => {
  assert.equal(getSessionProgress("thread-1"), undefined);

  applySessionProgress(item(), "primary");
  assert.deepEqual(getSessionProgress("thread-1"), item());

  applySessionProgress(item({ turn_id: "turn-0", finished: true }), "primary");
  assert.deepEqual(getSessionProgress("thread-1"), item());

  applySessionProgress(item({ thread_id: "thread-2", turn_id: "turn-2", provider: "codex", phase: "starting" }), "remote:thread-2");
  clearSessionProgress("remote:thread-2");
  assert.equal(getSessionProgress("thread-2"), undefined);
  assert.deepEqual(getSessionProgress("thread-1"), item());

  applySessionProgress(item({ finished: true }), "primary");
  assert.equal(getSessionProgress("thread-1"), undefined);
});

test("one follower leaving keeps progress for another mounted screen", () => {
  const remote = {
    onNotification: () => () => {},
    onStatus: () => () => {},
  };
  setSessionProgressRouter(() => remote);
  const stopFirst = followThreadSessionProgress("thread-1");
  const stopSecond = followThreadSessionProgress("thread-1");
  applySessionProgress(item(), "remote:thread-1");

  stopFirst();
  assert.deepEqual(getSessionProgress("thread-1"), item());

  stopSecond();
  assert.equal(getSessionProgress("thread-1"), undefined);
});
