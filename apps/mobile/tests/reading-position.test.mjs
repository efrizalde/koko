import assert from "node:assert/strict";
import test from "node:test";
import {
  boundPositions,
  parsePositions,
  planRestore,
  restoreOffset,
  scrollSample,
  READING_POSITION_LIMIT,
} from "../src/state/readingPositionModel.ts";

const saved = (patch = {}) => ({
  anchorKey: "t2:assistant:a2",
  anchorTurnId: "t2",
  contextKey: "t2:user:u2",
  prevKey: "t2:user:u2",
  nextKey: "t2:turn_end:e2",
  offset: 120,
  fraction: 0.25,
  tailSeq: 42,
  tailKey: "t3:assistant:a3",
  savedAt: 1000,
  ...patch,
});
const current = (patch = {}) => ({
  tailSeq: 42,
  tailKey: "t3:assistant:a3",
  rowKeys: ["t2:user:u2", "t2:assistant:a2", "t2:turn_end:e2", "t3:assistant:a3"],
  hasEarlier: false,
  ...patch,
});

test("returning with an unchanged tail restores the anchor", () => {
  const plan = planRestore(saved(), current());
  assert.equal(plan.kind, "anchor");
  assert.equal(plan.key, "t2:assistant:a2");
  assert.equal(plan.offset, 120);
  assert.equal(plan.fraction, 0.25);
  assert.equal(plan.contextKey, "t2:user:u2");
  assert.equal(plan.fellBack, false);
});

test("no saved place lands at the tail", () => {
  assert.deepEqual(planRestore(null, current()), { kind: "tail", reason: "none" });
  assert.deepEqual(planRestore(undefined, current()), { kind: "tail", reason: "none" });
});

test("new content at the tail lands at the tail, not the old place", () => {
  // A new reply row.
  assert.equal(planRestore(saved(), current({ tailKey: "t4:assistant:a4", tailSeq: 50 })).kind, "tail");
  // The same tail row, but later events grew it.
  assert.equal(planRestore(saved(), current({ tailSeq: 43 })).kind, "tail");
});

test("an anchor in unloaded history asks for another page", () => {
  const plan = planRestore(saved(), current({ rowKeys: ["t3:assistant:a3"], hasEarlier: true }));
  assert.deepEqual(plan, { kind: "page", key: "t2:assistant:a2" });
});

test("a deleted anchor falls back to its nearest survivor and its question", () => {
  const withoutAnchor = current({
    rowKeys: ["t2:user:u2", "t2:turn_end:e2", "t3:assistant:a3"],
  });
  const plan = planRestore(saved(), withoutAnchor);
  assert.equal(plan.kind, "anchor");
  assert.equal(plan.key, "t2:turn_end:e2");
  assert.equal(plan.contextKey, "t2:user:u2");
  assert.equal(plan.fellBack, true);

  const onlyQuestion = planRestore(
    saved(),
    current({ rowKeys: ["t2:user:u2", "t3:assistant:a3"] }),
  );
  assert.equal(onlyQuestion.key, "t2:user:u2");
  assert.equal(onlyQuestion.contextKey, "t2:user:u2");
});

test("an anchor gone with no survivor falls back to the tail", () => {
  const plan = planRestore(saved(), current({ rowKeys: ["t3:assistant:a3"] }));
  assert.deepEqual(plan, { kind: "tail", reason: "anchor-gone" });
});

test("scroll samples judge tail, away, and short lists", () => {
  const geometry = { contentHeight: 4000, viewportHeight: 800 };
  assert.equal(scrollSample({ ...geometry, offsetY: 3200 }), "at-tail");
  assert.equal(scrollSample({ ...geometry, offsetY: 3190 }), "at-tail");
  assert.equal(scrollSample({ ...geometry, offsetY: 1000 }), "away");
});

test("a late short-list sample never reads as at-tail", () => {
  // Viewport grew past the content after scrolling up.
  assert.equal(
    scrollSample({ offsetY: 0, contentHeight: 700, viewportHeight: 900 }),
    "unscrollable",
  );
  // Content reflowed or a deletion shrank it to fit.
  assert.equal(
    scrollSample({ offsetY: 0, contentHeight: 810, viewportHeight: 800 }),
    "unscrollable",
  );
  assert.equal(
    scrollSample({ offsetY: 0, contentHeight: 0, viewportHeight: 800 }),
    "unscrollable",
  );
});

test("the intra-row offset scales with the row's current height", () => {
  // Same message under a larger font: a quarter through a taller row.
  assert.equal(restoreOffset({ offset: 120, fraction: 0.25 }, 960), 240);
  assert.equal(restoreOffset({ offset: 120, fraction: 0.25 }, undefined), 120);
  assert.equal(restoreOffset({ offset: 120, fraction: 2 }, 400), 400);
  assert.equal(restoreOffset({ offset: -5, fraction: 0 }, undefined), 0);
});

test("storage is bounded, keeping the most recent places", () => {
  const positions = {};
  for (let i = 0; i < READING_POSITION_LIMIT + 5; i++)
    positions[`thread-${i}`] = saved({ savedAt: i });
  const bounded = boundPositions(positions);
  assert.equal(Object.keys(bounded).length, READING_POSITION_LIMIT);
  assert.equal(bounded["thread-0"], undefined);
  assert.ok(bounded[`thread-${READING_POSITION_LIMIT + 4}`]);
});

test("stored positions parse defensively", () => {
  const parsed = parsePositions({
    good: saved(),
    "bad-anchor": saved({ anchorKey: "" }),
    "bad-seq": saved({ tailSeq: "42" }),
    "bad-offset": saved({ offset: Number.NaN }),
    junk: "nope",
  });
  assert.deepEqual(Object.keys(parsed), ["good"]);
  assert.deepEqual(parsePositions(null), {});
  assert.deepEqual(parsePositions([saved()]), {});
  // Out-of-range values clamp instead of restoring somewhere wrong.
  const clamped = parsePositions({ t: saved({ offset: -10, fraction: 7 }) });
  assert.equal(clamped.t.offset, 0);
  assert.equal(clamped.t.fraction, 1);
});
