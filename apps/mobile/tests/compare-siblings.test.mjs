import assert from "node:assert/strict";
import test from "node:test";
import { comparisonSiblings, nextComparisonSibling } from "../src/state/compareModel.ts";

const thread = (id, extra = {}) => ({
  id,
  title: id,
  status: "idle",
  created_at: "2026-12-25T00:00:00Z",
  updated_at: "2026-12-25T00:00:00Z",
  ...extra,
});
const run = (id, created, extra = {}) =>
  thread(id, { comparison_group_id: "group-1", created_at: created, ...extra });

test("siblings are the live runs of one group, oldest first", () => {
  const a = run("a", "2026-12-25T01:00:00Z");
  const b = run("b", "2026-12-25T02:00:00Z");
  const c = run("c", "2026-12-25T03:00:00Z", { status: "archived" });
  const other = thread("other", { comparison_group_id: "group-2" });
  const plain = thread("plain");
  const threads = [b, c, other, plain, a];
  assert.deepEqual(comparisonSiblings(threads, a).map((t) => t.id), ["a", "b"]);
  assert.deepEqual(comparisonSiblings(threads, plain), []);
  assert.deepEqual(comparisonSiblings(threads, c), []);
});

test("switching cycles through the runs and wraps", () => {
  const a = run("a", "2026-12-25T01:00:00Z");
  const b = run("b", "2026-12-25T02:00:00Z");
  const c = run("c", "2026-12-25T03:00:00Z");
  const threads = [c, a, b];
  assert.equal(nextComparisonSibling(threads, a).id, "b");
  assert.equal(nextComparisonSibling(threads, b).id, "c");
  assert.equal(nextComparisonSibling(threads, c).id, "a");
});

test("a lone remaining run has nowhere to switch", () => {
  const a = run("a", "2026-12-25T01:00:00Z");
  const b = run("b", "2026-12-25T02:00:00Z", { status: "archived" });
  assert.equal(nextComparisonSibling([a, b], a), null);
  assert.equal(nextComparisonSibling([thread("plain")], thread("plain")), null);
});

test("a blank comparison group links nothing", () => {
  const a = thread("a", { comparison_group_id: "   " });
  const b = thread("b", { comparison_group_id: "   " });
  assert.deepEqual(comparisonSiblings([a, b], a), []);
  assert.equal(nextComparisonSibling([a, b], a), null);
});
