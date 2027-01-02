// Opening a link out of the preview: a failed open says so instead of
// leaving the tap silent.
import assert from "node:assert/strict";
import test from "node:test";
import { openPreviewLinkWithToast } from "../src/features/previewLinkOpen.ts";

test("an opened preview link needs no toast", async () => {
  const opened = [];
  const toasts = [];
  await openPreviewLinkWithToast(
    "https://example.test/page",
    async (url) => opened.push(url),
    (text) => toasts.push(text),
  );
  assert.deepEqual(opened, ["https://example.test/page"]);
  assert.deepEqual(toasts, []);
});

test("a failed preview link open says so", async () => {
  const toasts = [];
  await openPreviewLinkWithToast(
    "https://example.test/page",
    async () => {
      throw new Error("no browser");
    },
    (text) => toasts.push(text),
  );
  assert.deepEqual(toasts, ["Could not open the link"]);
});
