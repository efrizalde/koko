import { expect, test } from "bun:test";
import { allThreadTags, formatThreadTags, normalizeThreadTags, parseThreadTags, threadHasTag } from "./threadTags.ts";

test("tags normalize the way the daemon stores them", () => {
  expect(normalizeThreadTags([" urgent ", "Urgent", "", "waiting  on  review"])).toEqual(["urgent", "waiting on review"]);
  expect(normalizeThreadTags(null)).toEqual([]);
  expect(normalizeThreadTags(["x".repeat(40)])).toEqual(["x".repeat(24)]);
  expect(normalizeThreadTags(Array.from({ length: 12 }, (_, i) => `tag-${i}`))).toHaveLength(8);
});

test("the editor field round-trips", () => {
  expect(formatThreadTags(["urgent", "waiting"])).toBe("urgent, waiting");
  expect(parseThreadTags("urgent, waiting")).toEqual(["urgent", "waiting"]);
  expect(parseThreadTags(formatThreadTags(["experiment"]))).toEqual(["experiment"]);
  expect(parseThreadTags("  , ,")).toEqual([]);
});

test("the filter list collects each tag once, sorted", () => {
  const threads = [{ tags: ["waiting", "Urgent"] }, { tags: ["urgent", "experiment"] }, {}, { tags: null }];
  expect(allThreadTags(threads)).toEqual(["experiment", "Urgent", "waiting"]);
  expect(threadHasTag(threads[0]!, "URGENT")).toBe(true);
  expect(threadHasTag(threads[0]!, "experiment")).toBe(false);
  expect(threadHasTag({}, null)).toBe(true);
});
