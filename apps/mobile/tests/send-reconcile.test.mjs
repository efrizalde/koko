import assert from "node:assert/strict";
import test from "node:test";
import { SendReconciler } from "../src/state/sendReconcileModel.ts";

const send = (id) => ({ threadId: "thread", id, message: { parts: [{ type: "text", text: id }] } });

test("a send dropped mid-flight resends with the same id on reconnect and settles once", async () => {
  const reconciler = new SendReconciler();
  reconciler.add(send("m1"));
  const attempts = [];
  // Still offline on the first trigger: the send keeps waiting, visibly pending.
  await reconciler.flush(async (s) => { attempts.push(s.id); return "waiting"; });
  assert.equal(reconciler.size, 1);
  // The link returns: the same message id goes out again, so the daemon
  // dedupes a copy that already landed instead of duplicating the turn.
  await reconciler.flush(async (s) => { attempts.push(s.id); return "delivered"; });
  assert.deepEqual(attempts, ["m1", "m1"]);
  assert.equal(reconciler.size, 0);
});

test("a daemon refusal settles as failed and is never resent", async () => {
  const reconciler = new SendReconciler();
  reconciler.add(send("m1"));
  let attempts = 0;
  await reconciler.flush(async () => { attempts++; return "failed"; });
  await reconciler.flush(async () => { attempts++; return "delivered"; });
  assert.equal(attempts, 1);
  assert.equal(reconciler.size, 0);
});

test("overlapping reconnect and foreground flushes share one pass", async () => {
  const reconciler = new SendReconciler();
  reconciler.add(send("m1"));
  reconciler.add(send("m2"));
  const attempts = [];
  const attempt = async (s) => {
    attempts.push(s.id);
    await new Promise((resolve) => setImmediate(resolve));
    return "delivered";
  };
  await Promise.all([reconciler.flush(attempt), reconciler.flush(attempt)]);
  assert.deepEqual(attempts, ["m1", "m2"], "each send is resent once, in order");
  assert.equal(reconciler.size, 0);
});

test("a send dropped while a flush runs joins that flush", async () => {
  const reconciler = new SendReconciler();
  reconciler.add(send("m1"));
  const attempts = [];
  let releaseFirst;
  const firstAttempt = new Promise((resolve) => { releaseFirst = resolve; });
  const flushing = reconciler.flush(async (s) => {
    attempts.push(s.id);
    if (s.id === "m1") await firstAttempt;
    return "delivered";
  });
  // A second send loses its connection while the reconnect flush is still
  // resending the first. The running flush is the trigger that should take
  // it too, instead of leaving it for a later retry.
  reconciler.add(send("m2"));
  releaseFirst();
  await flushing;
  assert.deepEqual(attempts, ["m1", "m2"]);
  assert.equal(reconciler.size, 0);
});

test("a send settled another way is forgotten and never resent", async () => {
  const reconciler = new SendReconciler();
  reconciler.add(send("m1"));
  reconciler.remove("m1");
  let attempts = 0;
  await reconciler.flush(async () => { attempts++; return "delivered"; });
  assert.equal(attempts, 0);
});
