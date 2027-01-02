import assert from "node:assert/strict";
import test from "node:test";
import { openVisualLink } from "../src/features/visualLinkOpen.ts";

test("a visual link that opens reports nothing", async () => {
  const opened = [];
  await openVisualLink(
    "https://example.test/page",
    async (url) => opened.push(url),
    () => assert.fail("no failure"),
  );
  assert.deepEqual(opened, ["https://example.test/page"]);
});

test("a failed visual link open says so, and its retry opens the same link", async () => {
  const opened = [];
  const failures = [];
  let retry;
  await openVisualLink(
    "https://example.test/page",
    async (url) => {
      opened.push(url);
      if (opened.length === 1) throw new Error("no app can open this");
    },
    (error, again) => {
      failures.push(error.message);
      retry = again;
    },
  );
  assert.deepEqual(failures, ["no app can open this"]);
  retry();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(opened, ["https://example.test/page", "https://example.test/page"]);
  assert.deepEqual(failures, ["no app can open this"], "a retry that lands reports nothing more");
});
