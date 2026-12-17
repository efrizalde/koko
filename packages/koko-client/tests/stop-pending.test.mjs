import assert from "node:assert/strict";
import test from "node:test";
import {
  clearStopPending,
  requestStopPending,
  STOP_PENDING_TIMEOUT_MS,
  stopPendingActive,
} from "../src/stopPending.ts";

const T0 = 1_000_000;

test("the first stop request sends and enters the pending state", () => {
  const { pending, send } = requestStopPending(null, "thread-a", true, T0);
  assert.equal(send, true);
  assert.deepEqual(pending, { threadId: "thread-a", requestedAt: T0 });
  assert.equal(stopPendingActive(pending, "thread-a", true, T0), true);
});

test("repeat requests while pending send no extra interrupt", () => {
  const first = requestStopPending(null, "thread-a", true, T0);
  for (const at of [T0, T0 + 1, T0 + STOP_PENDING_TIMEOUT_MS - 1]) {
    const again = requestStopPending(first.pending, "thread-a", true, at);
    assert.equal(again.send, false);
    assert.equal(again.pending, first.pending);
  }
});

test("no pending state without a running turn", () => {
  assert.deepEqual(requestStopPending(null, "thread-a", false, T0), {
    pending: null,
    send: false,
  });
});

test("the pending state clears when the run ends or the thread changes", () => {
  const { pending } = requestStopPending(null, "thread-a", true, T0);
  assert.equal(stopPendingActive(pending, "thread-a", false, T0), false);
  assert.equal(stopPendingActive(pending, "thread-b", true, T0), false);
  assert.equal(stopPendingActive(pending, null, true, T0), false);
  // A stop for the other thread starts its own pending state.
  const other = requestStopPending(pending, "thread-b", true, T0 + 1);
  assert.equal(other.send, true);
  assert.deepEqual(other.pending, { threadId: "thread-b", requestedAt: T0 + 1 });
});

test("a failed request or a dropped connection clears the pending state", () => {
  const { pending } = requestStopPending(null, "thread-a", true, T0);
  assert.equal(clearStopPending(pending, "thread-a"), null);
  assert.equal(clearStopPending(pending), null);
  // A late failure for another thread leaves this one pending.
  assert.equal(clearStopPending(pending, "thread-b"), pending);
  // After clearing, Stop can be asked again at once.
  assert.equal(requestStopPending(null, "thread-a", true, T0 + 1).send, true);
});

test("the timeout resets a pending state whose run-end was missed", () => {
  const { pending } = requestStopPending(null, "thread-a", true, T0);
  const at = T0 + STOP_PENDING_TIMEOUT_MS;
  assert.equal(stopPendingActive(pending, "thread-a", true, at), false);
  const retry = requestStopPending(pending, "thread-a", true, at);
  assert.equal(retry.send, true);
  assert.deepEqual(retry.pending, { threadId: "thread-a", requestedAt: at });
});
