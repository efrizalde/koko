import assert from "node:assert/strict";
import test from "node:test";
import { canSteerQueued, steerQueued } from "../src/state/steerQueued.ts";

const item = { thread_id: "thread", id: "old", message: { parts: [{ text: "change course" }] } };
const thread = { id: "thread", status: "running", provider: { kind: "codex" } };

test("Steer now is limited to actionable follow-ups on the running provider", () => {
  assert.ok(canSteerQueued(thread, item));
  for (const patch of [{ status: "idle" }, { id: "other" }, { provider: "unsupported" }, { subagent: {} }]) {
    assert.equal(canSteerQueued({ ...thread, ...patch }, item), false);
  }
  assert.equal(canSteerQueued(thread, { ...item, paused: true }), false);
  assert.equal(canSteerQueued(thread, { ...item, blocked_reason: "image" }), false);
});

test("a stale queue removal cannot send a duplicate", async () => {
  const calls = [];
  await assert.rejects(steerQueued(async method => {
    calls.push(method);
    throw new Error("already dispatched");
  }, item, "turn", "new", assert.fail), /already dispatched/);
  assert.deepEqual(calls, ["queue.remove"]);
});

test("steering preserves message parts and targets the original turn", async () => {
  const calls = [];
  const result = await steerQueued(async (method, params) => calls.push([method, params]), item, "turn", "new", assert.fail);
  assert.equal(result, "sent");
  assert.deepEqual(calls, [
    ["queue.remove", { thread_id: "thread", id: "old" }],
    ["threads.steer", { thread_id: "thread", id: "new", message: item.message, expected_turn_id: "turn" }],
  ]);
});

test("only a confirmed ended turn requeues, uncertain failures go to recovery", async () => {
  for (const ended of [true, false]) {
    const calls = [];
    const failures = [];
    const result = await steerQueued(async (method, params) => {
      calls.push(method);
      if (method === "threads.steer") {
        if (ended) throw { data: { problem: { kind: "conflict", subject: "steer_turn_ended" } } };
        throw new Error("connection lost");
      }
      if (method === "queue.add") assert.deepEqual(params, { thread_id: "thread", id: "new", message: item.message });
    }, item, "turn", "new", error => failures.push(error));
    assert.equal(result, ended ? "queued" : "failed");
    assert.equal(failures.length, ended ? 0 : 1);
    assert.equal(calls.length, ended ? 3 : 2);
  }
});
