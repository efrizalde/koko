import assert from "node:assert/strict";
import test from "node:test";
import { runUndo } from "../src/features/undoAttempt.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a failed Undo reports the error with a retry that runs the write again", async () => {
  let calls = 0;
  const failures = [];
  runUndo(
    async () => {
      calls++;
      if (calls < 3) throw Error(`refused ${calls}`);
    },
    (error, retry) => failures.push({ message: error.message, retry }),
  );
  await tick();
  assert.equal(calls, 1);
  assert.deepEqual(failures.map((f) => f.message), ["refused 1"]);

  failures[0].retry();
  await tick();
  assert.equal(calls, 2);
  assert.deepEqual(failures.map((f) => f.message), ["refused 1", "refused 2"]);

  failures[1].retry();
  await tick();
  assert.equal(calls, 3);
  assert.equal(failures.length, 2, "a retry that lands reports nothing");
});

test("an Undo that lands first try reports nothing", async () => {
  let calls = 0;
  const failures = [];
  runUndo(async () => { calls++; }, (error) => failures.push(error));
  await tick();
  assert.equal(calls, 1);
  assert.deepEqual(failures, []);
});
