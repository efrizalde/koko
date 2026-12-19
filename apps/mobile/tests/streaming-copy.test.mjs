// Copy while streaming (#1154): the clipboard gets the text as it stood at
// tap time, verbatim, and later streamed text never joins it.
import assert from "node:assert/strict";
import test from "node:test";
import { copyStreamingReply } from "../src/features/streamingCopy.ts";

test("copy snapshots the text at tap time, not at menu-open or write-resolve time", async () => {
  let live = "first half";
  const written = [];
  let confirmed = 0;
  // The menu opened when the text was "first"; more arrived before the tap.
  const atMenuOpen = "first";
  assert.notEqual(atMenuOpen, live);
  await copyStreamingReply(
    () => live,
    async (text) => {
      // More text streams in while the clipboard write is in flight.
      live = "first half and the rest";
      written.push(text);
    },
    () => confirmed++,
  );
  assert.deepEqual(written, ["first half"]);
  assert.equal(confirmed, 1);
});

test("the copied text is verbatim, including trailing whitespace and fences", async () => {
  const text = "run:\n```sh\nmake it so\n```\n";
  const written = [];
  await copyStreamingReply(() => text, async (t) => written.push(t), () => {});
  assert.deepEqual(written, [text]);
});

test("confirmation waits for the clipboard write", async () => {
  const order = [];
  await copyStreamingReply(
    () => "hi",
    async () => order.push("write"),
    () => order.push("confirm"),
  );
  assert.deepEqual(order, ["write", "confirm"]);
});
