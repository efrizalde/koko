import assert from "node:assert/strict";
import test from "node:test";
import {
  CONVERSATION_MIN_WIDTH,
  LIST_MIN_WIDTH,
  planSplitLayout,
  SPLIT_MIN_SAFE_HEIGHT,
  SPLIT_MIN_WIDTH,
  WIDE_MIN_WIDTH,
} from "../src/state/splitLayout.ts";

const plan = (patch = {}) =>
  planSplitLayout({
    width: 800,
    height: 1000,
    insets: { left: 0, right: 0, top: 0, bottom: 0 },
    preferredSidebarWidth: 300,
    ...patch,
  });

test("the split threshold is the list minimum plus the conversation minimum", () => {
  assert.equal(SPLIT_MIN_WIDTH, LIST_MIN_WIDTH + CONVERSATION_MIN_WIDTH);
  assert.ok(SPLIT_MIN_WIDTH < 700, "the narrow band sits below the old fixed threshold");
});

test("at the narrowest split width both panes are usable and the handle hides", () => {
  const p = plan({ width: SPLIT_MIN_WIDTH });
  assert.equal(p.regular, true);
  assert.equal(p.sidebarWidth, LIST_MIN_WIDTH);
  assert.equal(p.conversationWidth, CONVERSATION_MIN_WIDTH);
  assert.equal(p.resizeAdjustable, false);
  assert.equal(p.wide, false);
});

test("below the derived width the single-column stack returns", () => {
  assert.equal(plan({ width: SPLIT_MIN_WIDTH - 1 }).regular, false);
  assert.equal(plan({ width: 430, height: 900 }).regular, false);
});

test("insets are subtracted before measuring the fit", () => {
  const insets = { left: 47, right: 47, top: 0, bottom: 21 };
  // 678 physical points leave exactly the derived safe width.
  assert.equal(plan({ width: SPLIT_MIN_WIDTH + 94, insets }).regular, true);
  assert.equal(plan({ width: SPLIT_MIN_WIDTH + 93, insets }).regular, false);
  // A window that only fits before insets stacks.
  assert.equal(plan({ width: 640, insets }).regular, false);
});

test("too little safe height stacks even at a wide width", () => {
  assert.equal(plan({ width: 1024, height: SPLIT_MIN_SAFE_HEIGHT }).regular, true);
  assert.equal(plan({ width: 1024, height: SPLIT_MIN_SAFE_HEIGHT - 1 }).regular, false);
  const insets = { left: 0, right: 0, top: 24, bottom: 34 };
  assert.equal(plan({ width: 1024, height: SPLIT_MIN_SAFE_HEIGHT + 57, insets }).regular, false);
});

test("a hinge or separator dividing the window stacks", () => {
  assert.equal(plan({ width: 900, hasSeparator: true }).regular, false);
  assert.equal(plan({ width: 900, hasSeparator: false }).regular, true);
});

test("the list narrows to fit in the narrow band and is floored", () => {
  const p = plan({ width: 620.9, preferredSidebarWidth: 300 });
  assert.equal(p.regular, true);
  assert.equal(p.sidebarWidth, 260);
  assert.ok(p.conversationWidth >= CONVERSATION_MIN_WIDTH);
  // Fractional widths never squeeze the conversation under its minimum.
  for (let w = SPLIT_MIN_WIDTH; w < 760; w += 0.37) {
    const q = plan({ width: w, preferredSidebarWidth: 440 });
    assert.ok(q.conversationWidth >= CONVERSATION_MIN_WIDTH, `width ${w}`);
    assert.ok(q.sidebarWidth >= LIST_MIN_WIDTH, `width ${w}`);
    assert.equal(q.sidebarWidth, Math.floor(q.sidebarWidth));
  }
});

test("the preferred width returns once there is room for it", () => {
  assert.equal(plan({ width: 660, preferredSidebarWidth: 300 }).sidebarWidth, 300);
  assert.equal(plan({ width: 1024, preferredSidebarWidth: 440 }).sidebarWidth, 440);
  // A preferred width that would squeeze the conversation is capped.
  assert.equal(plan({ width: 760, preferredSidebarWidth: 440 }).sidebarWidth, 400);
});

test("the resize handle appears only when the list can actually change width", () => {
  // Cap at or below the handle floor: no range, hidden.
  assert.equal(plan({ width: 608 }).resizeAdjustable, false);
  assert.equal(plan({ width: 609 }).resizeAdjustable, true);
  assert.equal(plan({ width: 800 }).resizeAdjustable, true);
  assert.equal(plan({ width: 500 }).resizeAdjustable, false);
  const p = plan({ width: 640 });
  assert.equal(p.resizeMinWidth, 248);
  assert.equal(p.resizeMaxWidth, 280);
});

test("the wider tier keeps its old threshold", () => {
  assert.equal(WIDE_MIN_WIDTH, 700);
  assert.equal(plan({ width: 699 }).wide, false);
  assert.equal(plan({ width: 700 }).wide, true);
  const insets = { left: 47, right: 47, top: 0, bottom: 0 };
  assert.equal(plan({ width: 793, insets }).wide, false);
  assert.equal(plan({ width: 794, insets }).wide, true);
});

test("degenerate sizes never split", () => {
  assert.equal(plan({ width: NaN }).regular, false);
  assert.equal(plan({ width: 0, height: 0 }).regular, false);
  assert.equal(plan({ width: 800, preferredSidebarWidth: NaN }).sidebarWidth, 300);
});
