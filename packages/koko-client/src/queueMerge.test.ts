import { expect, test } from "bun:test";
import { canCancelQueued, canMergeQueued, isQueueMergeRefusal, mergeConfirmation, previousQueuedId } from "./queueMerge.ts";
import type { ContentPart, QueuedMessage } from "./types.ts";

const item = (id: string, parts: ContentPart[] = [{ type: "text", text: id }]): QueuedMessage => ({
  id,
  thread_id: "t",
  message: { parts },
});
const text = (value: string): ContentPart => ({ type: "text", text: value });
const file = (name: string): ContentPart => ({ type: "attachment", asset_id: name, name, media_type: "text/plain", size: 1 });
const image = (name: string): ContentPart => ({ type: "attachment", asset_id: name, name, media_type: "image/png", size: 1 });
const queue = [item("a"), item("b"), item("c")];

test("a merge names the follow-up directly before it", () => {
  expect(previousQueuedId(queue, "b")).toBe("a");
  expect(previousQueuedId(queue, "c")).toBe("b");
  expect(previousQueuedId(queue, "a")).toBeNull();
  expect(previousQueuedId(queue, "gone")).toBeNull();
  expect(canMergeQueued(queue, "a")).toBe(false);
  expect(canMergeQueued(queue, "b")).toBe(true);
});

test("a relayed follow-up never merges, on either side", () => {
  const relayed = item("r", [
    { type: "thread_message", message_id: "m", from_title: "Other", purpose: "message", body: "hi" },
  ]);
  expect(canMergeQueued([item("a"), relayed], "r")).toBe(false);
  expect(canMergeQueued([relayed, item("b")], "b")).toBe(false);
});

test("plain text merges need no confirmation", () => {
  expect(mergeConfirmation(queue, "b")).toBeNull();
  // An attachment after its message's text keeps its paragraph.
  expect(mergeConfirmation([item("a", [text("look"), image("a.png")]), item("b")], "b")).toBeNull();
  expect(mergeConfirmation([item("a"), item("b", [text("and this"), file("notes.txt")])], "b")).toBeNull();
});

test("an attachment an edit would move asks first, naming the confirmed order", () => {
  // Attachment before text in the later message.
  expect(mergeConfirmation([item("a", [text("first")]), item("b", [image("shot.png"), text("second")])], "b")).toEqual({
    order: ["Text: first", "Image: shot.png", "Text: second"],
  });
  // Interleaved in the first message.
  expect(
    mergeConfirmation([item("a", [text("before"), file("data.csv"), text("after")]), item("b", [text("more")])], "b"),
  ).toEqual({ order: ["Text: before", "File: data.csv", "Text: after", "Text: more"] });
  // The later message opens with an attachment: it lands on the first paragraph.
  expect(mergeConfirmation([item("a", [text("first")]), item("b", [image("shot.png")])], "b")).toEqual({
    order: ["Text: first", "Image: shot.png"],
  });
  // Attachments with no text before them, then text in the later message:
  // an edit joins the text first, so the attachments would move behind it.
  expect(mergeConfirmation([item("a", [image("shot.png")]), item("b", [text("second")])], "b")).toEqual({
    order: ["Image: shot.png", "Text: second"],
  });
  // No text on either side: nothing for an edit to reorder.
  expect(mergeConfirmation([item("a", [image("a.png")]), item("b", [image("b.png")])], "b")).toBeNull();
});

test("a shortened merge label never splits a character at the cut", () => {
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
  // The joined emoji is the 57th character: it stays whole before the ellipsis.
  const long = `${"a".repeat(56)}${family}bbbbb`;
  expect(mergeConfirmation([item("a", [image("shot.png")]), item("b", [text(long)])], "b")).toEqual({
    order: ["Image: shot.png", `Text: ${"a".repeat(56)}${family}…`],
  });
  // A line within the limit in characters is not cut for its byte length.
  const flags = "\u{1F1EF}\u{1F1F5}".repeat(20);
  expect(mergeConfirmation([item("a", [image("shot.png")]), item("b", [text(flags)])], "b")).toEqual({
    order: ["Image: shot.png", `Text: ${flags}`],
  });
});

test("the four typed refusals are recognized for a re-read", () => {
  const refusal = (subject: string) => ({ message: "x", data: { problem: { kind: "conflict", subject, detail: "x" } } });
  expect(isQueueMergeRefusal(refusal("queue_merge_gone"))).toBe(true);
  expect(isQueueMergeRefusal(refusal("queue_merge_stale"))).toBe(true);
  expect(isQueueMergeRefusal(refusal("queue_merge_boundary"))).toBe(true);
  expect(isQueueMergeRefusal(refusal("queue_merge_incompatible"))).toBe(true);
  expect(isQueueMergeRefusal(refusal("queue_boundary"))).toBe(false);
  expect(isQueueMergeRefusal(new Error("boom"))).toBe(false);
});

test("cancelling stays available under a stuck edit lock, and only there", () => {
  expect(canCancelQueued({})).toBe(true);
  expect(canCancelQueued({ editLocked: true })).toBe(true);
  expect(canCancelQueued({ editLocked: true, busy: true })).toBe(false);
  expect(canCancelQueued({ editLocked: true, readOnly: true })).toBe(false);
  expect(canCancelQueued({ editLocked: true, steering: true })).toBe(false);
  expect(canCancelQueued({ sent: true })).toBe(false);
});

test("rows whose paused states differ never merge; agreeing rows do", () => {
  const paused = { ...item("p"), paused: true };
  expect(canMergeQueued([item("a"), paused], "p")).toBe(false);
  expect(canMergeQueued([paused, item("b")], "b")).toBe(false);
  expect(canMergeQueued([paused, { ...item("q"), paused: true }], "q")).toBe(true);
});
