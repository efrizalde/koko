import assert from "node:assert/strict";
import test from "node:test";
import { copyWithFeedback } from "../src/ui/copyFeedback.ts";

test("a copied block says so, and only after the write lands", async () => {
  const said = [];
  await copyWithFeedback(async () => {}, (m) => said.push(m), () => assert.fail("no failure"));
  assert.deepEqual(said, ["Copied"]);
});

test("a failed copy says so instead, and its retry copies again", async () => {
  const said = [];
  let attempts = 0;
  let retry;
  await copyWithFeedback(
    async () => { if (++attempts === 1) throw new Error("clipboard busy"); },
    (m) => said.push(m),
    (error, again) => { said.push(String(error.message)); retry = again; },
  );
  assert.deepEqual(said, ["clipboard busy"]);
  retry();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.deepEqual(said, ["clipboard busy", "Copied"]);
});
