// Opening a pull request link: a failed open says so instead of leaving
// the tap silent.
import assert from "node:assert/strict";
import test from "node:test";
import { openPullLinkWithToast } from "../src/features/pullLinkOpen.ts";

test("an opened pull request needs no toast", async () => {
  const opened = [];
  const toasts = [];
  await openPullLinkWithToast(
    "https://example.test/pull/1",
    async (url) => opened.push(url),
    (text) => toasts.push(text),
  );
  assert.deepEqual(opened, ["https://example.test/pull/1"]);
  assert.deepEqual(toasts, []);
});

test("a failed open says so", async () => {
  const toasts = [];
  await openPullLinkWithToast(
    "https://example.test/pull/1",
    async () => {
      throw new Error("no browser");
    },
    (text) => toasts.push(text),
  );
  assert.deepEqual(toasts, ["Could not open the pull request"]);
});
