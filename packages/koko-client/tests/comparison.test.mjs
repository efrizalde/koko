import assert from "node:assert/strict";
import test from "node:test";
import { comparisonLabels } from "../src/comparison.ts";

const run = (id, created_at, extra = {}) => ({ id, comparison_group_id: "g1", created_at, ...extra });

test("a run listed twice counts once, so a lone run gets no label", () => {
  const lone = run("only", "2026-12-28T10:00:00Z");
  assert.deepEqual([...comparisonLabels([lone, { ...lone }])], []);
});

test("a duplicated row does not inflate or renumber a set of runs", () => {
  const threads = [
    run("first", "2026-12-28T10:00:00Z"),
    run("second", "2026-12-28T10:01:00Z"),
    run("third", "2026-12-28T10:02:00Z"),
    // The same run listed again, with a later stamp, is still the first run.
    run("first", "2026-12-28T10:03:00Z"),
    run("archived", "2026-12-28T10:04:00Z", { status: "archived" }),
  ];
  assert.deepEqual([...comparisonLabels(threads)], [
    ["first", "Compare 1 of 3"],
    ["second", "Compare 2 of 3"],
    ["third", "Compare 3 of 3"],
  ]);
});
