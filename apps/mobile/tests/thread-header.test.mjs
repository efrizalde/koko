import assert from "node:assert/strict";
import test from "node:test";
import { compactHeaderText, headerSubtitle, mainConversation } from "../src/features/threadHeaderModel.ts";

test("the breadcrumb climbs to the topmost known ancestor and stops on a broken chain", () => {
  const threads = [
    { id: "root", title: "Root thread" },
    { id: "middle", title: "Middle", parent_thread_id: "root" },
    { id: "child", title: "Child", parent_thread_id: "middle" },
    { id: "orphan", title: "Orphan", parent_thread_id: "gone" },
  ];
  assert.deepEqual(mainConversation({ id: "child", parent_thread_id: "middle" }, threads), {
    id: "root",
    title: "Root thread",
  });
  assert.deepEqual(mainConversation({ id: "orphan", parent_thread_id: "gone" }, threads), {
    id: "gone",
    title: undefined,
  });
  assert.equal(mainConversation({ id: "root" }, threads), null);
});

test("a parent cycle ends at the last ancestor instead of looping", () => {
  const threads = [
    { id: "a", title: "A", parent_thread_id: "b" },
    { id: "b", title: "B", parent_thread_id: "a" },
  ];
  assert.deepEqual(mainConversation({ id: "a", parent_thread_id: "b" }, threads), { id: "b", title: "B" });
});

test("a title collapses newlines and repeated whitespace, and empty titles fall back", () => {
  assert.equal(compactHeaderText("  Fix\n the\t header  ", "New thread"), "Fix the header");
  assert.equal(compactHeaderText("   \n\t ", "New thread"), "New thread");
  assert.equal(compactHeaderText(undefined, "New thread"), "New thread");
  assert.equal(compactHeaderText("A very long title", "New thread"), "A very long title");
});

test("the subtitle joins project and branch, tolerating missing or blank parts", () => {
  assert.equal(headerSubtitle("Koko", "main"), "Koko · main");
  assert.equal(headerSubtitle("Koko", undefined), "Koko");
  assert.equal(headerSubtitle(undefined, "  feature/header\nfix "), "feature/header fix");
  assert.equal(headerSubtitle("   ", ""), "");
});
