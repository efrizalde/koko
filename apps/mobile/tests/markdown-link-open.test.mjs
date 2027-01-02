import assert from "node:assert/strict";
import test from "node:test";
import { openMarkdownLink } from "../src/ui/markdownLinkOpen.ts";

test("a markdown link that opens reports nothing", async () => {
  const opened = [];
  await openMarkdownLink(
    "https://example.test/page",
    async (url) => opened.push(url),
    () => assert.fail("no failure"),
  );
  assert.deepEqual(opened, ["https://example.test/page"]);
});

test("a failed markdown link open says so, and its retry opens the same link", async () => {
  const opened = [];
  const failures = [];
  let retry;
  await openMarkdownLink(
    "mailto:person@example.test",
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
  assert.deepEqual(opened, ["mailto:person@example.test", "mailto:person@example.test"]);
  assert.deepEqual(failures, ["no app can open this"], "a retry that lands reports nothing more");
});

test("a link that is not web or mail never leaves the app", async () => {
  await openMarkdownLink(
    "file:///tmp/secret",
    async () => assert.fail("must not open"),
    () => assert.fail("no failure"),
  );
});
