// Copy link feedback: success is claimed only after the clipboard write
// resolves, and a failed write says so instead of staying silent.
import assert from "node:assert/strict";
import test from "node:test";
import { copyLinkWithToast } from "../src/features/copyLink.ts";

test("a copied link confirms after the write resolves", async () => {
  const order = [];
  await copyLinkWithToast(
    "https://example.test/pull/1",
    async (text) => order.push(`write ${text}`),
    (text) => order.push(`toast ${text}`),
  );
  assert.deepEqual(order, ["write https://example.test/pull/1", "toast Link copied"]);
});

test("a failed copy says so and never claims success", async () => {
  const toasts = [];
  await copyLinkWithToast(
    "https://example.test/pull/1",
    async () => {
      throw new Error("clipboard unavailable");
    },
    (text) => toasts.push(text),
  );
  assert.deepEqual(toasts, ["Could not copy link"]);
});
