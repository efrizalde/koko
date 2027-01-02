// A model price save that the computer refuses must not close the editor
// as if it had saved; the values stay put and the failure is named.
import assert from "node:assert/strict";
import test from "node:test";
import { saveUsagePrice } from "../src/features/settings/usagePriceSave.ts";

test("a confirmed save closes the editor and shows no error", async () => {
  let done = 0;
  const error = await saveUsagePrice(async () => true, () => done++);
  assert.equal(error, "");
  assert.equal(done, 1);
});

test("a refused save keeps the editor open and says so", async () => {
  let done = 0;
  const error = await saveUsagePrice(async () => false, () => done++);
  assert.equal(error, "Could not save the price. Try again.");
  assert.equal(done, 0);
});

test("a save that throws keeps the editor open and says so", async () => {
  let done = 0;
  const error = await saveUsagePrice(
    async () => {
      throw new Error("offline");
    },
    () => done++,
  );
  assert.equal(error, "Could not save the price. Try again.");
  assert.equal(done, 0);
});
