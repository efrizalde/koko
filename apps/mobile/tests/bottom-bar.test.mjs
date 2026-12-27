import assert from "node:assert/strict";
import test from "node:test";
import {
  BOTTOM_BAR_SECTION_IDS,
  bottomBarLayout,
  moveBottomBarSection,
  parseBottomBarPrefs,
  reconcileBottomBarPrefs,
  serializeBottomBarPrefs,
  setBottomBarSectionHidden,
} from "../src/state/bottomBarModel.ts";

test("defaults show every section in order, none hidden", () => {
  const prefs = parseBottomBarPrefs(null);
  assert.deepEqual(prefs.order, [...BOTTOM_BAR_SECTION_IDS]);
  assert.deepEqual(prefs.hidden, []);
});

test("a saved order survives a round trip", () => {
  const prefs = {
    order: ["pulls", "pals", "tasks", "notes", "projects", "schedules", "activity", "usage", "sessions"],
    hidden: ["usage"],
  };
  assert.deepEqual(parseBottomBarPrefs(serializeBottomBarPrefs(prefs)), prefs);
});

test("an older saved order gains newer sections at the end, shown", () => {
  // Saved before "pals", "usage" and "sessions" existed, with notes hidden.
  const prefs = reconcileBottomBarPrefs({
    order: ["pulls", "tasks", "notes", "projects", "schedules", "activity"],
    hidden: ["notes"],
  });
  assert.deepEqual(prefs.order, [
    "pulls",
    "tasks",
    "notes",
    "projects",
    "schedules",
    "activity",
    "pals",
    "usage",
    "sessions",
  ]);
  assert.deepEqual(prefs.hidden, ["notes"]);
});

test("removed sections drop out and duplicates never show", () => {
  const prefs = reconcileBottomBarPrefs({
    order: ["tasks", "gone", "tasks", "notes", "gone"],
    hidden: ["gone", "notes", "notes"],
  });
  assert.equal(prefs.order.filter((id) => id === "tasks").length, 1);
  assert.equal(prefs.order.includes("gone"), false);
  assert.deepEqual([...prefs.order].sort(), [...BOTTOM_BAR_SECTION_IDS].sort());
  assert.deepEqual(prefs.hidden, ["notes"]);
});

test("garbage saved values fall back to defaults", () => {
  for (const raw of ["not json", "42", '"tasks"', "null"])
    assert.deepEqual(parseBottomBarPrefs(raw).order, [...BOTTOM_BAR_SECTION_IDS]);
  assert.deepEqual(reconcileBottomBarPrefs(undefined).hidden, []);
});

test("reordering moves one step and stops at the ends", () => {
  const prefs = parseBottomBarPrefs(null);
  const moved = moveBottomBarSection(prefs, "pulls", -1);
  assert.deepEqual(moved.order.slice(0, 5), ["pals", "tasks", "notes", "pulls", "projects"]);
  assert.equal(moveBottomBarSection(prefs, "pals", -1), prefs);
  assert.equal(moveBottomBarSection(prefs, "sessions", 1), prefs);
});

test("hiding keeps the section's place for when it returns", () => {
  let prefs = parseBottomBarPrefs(null);
  prefs = setBottomBarSectionHidden(prefs, "notes", true);
  assert.deepEqual(prefs.hidden, ["notes"]);
  assert.equal(prefs.order[2], "notes");
  prefs = setBottomBarSectionHidden(prefs, "notes", false);
  assert.deepEqual(prefs.hidden, []);
});

test("the bar shows the first enabled sections; the rest overflow", () => {
  const prefs = parseBottomBarPrefs(null);
  const { bar, overflow } = bottomBarLayout(prefs);
  assert.deepEqual(bar, ["pals", "tasks"]);
  assert.deepEqual(overflow, ["notes", "projects", "pulls", "schedules", "activity", "usage", "sessions"]);
});

test("few enough enabled sections leave the overflow empty", () => {
  let prefs = parseBottomBarPrefs(null);
  for (const id of ["notes", "projects", "pulls", "schedules", "activity", "usage", "sessions"])
    prefs = setBottomBarSectionHidden(prefs, id, true);
  const { bar, overflow } = bottomBarLayout(prefs);
  assert.deepEqual(bar, ["pals", "tasks"]);
  assert.deepEqual(overflow, []);
});

test("reorder and hide are reflected in the layout immediately", () => {
  let prefs = parseBottomBarPrefs(null);
  prefs = moveBottomBarSection(moveBottomBarSection(moveBottomBarSection(prefs, "pulls", -1), "pulls", -1), "pulls", -1);
  prefs = setBottomBarSectionHidden(prefs, "pals", true);
  const { bar, overflow } = bottomBarLayout(prefs);
  assert.deepEqual(bar, ["pulls", "tasks"]);
  assert.equal(overflow[0], "notes");
});

test("hiding every customizable section leaves an empty, usable layout", () => {
  const prefs = { order: [...BOTTOM_BAR_SECTION_IDS], hidden: [...BOTTOM_BAR_SECTION_IDS] };
  assert.deepEqual(bottomBarLayout(prefs), { bar: [], overflow: [] });
});

test("the current section stays reachable even when hidden", () => {
  const prefs = { order: [...BOTTOM_BAR_SECTION_IDS], hidden: [...BOTTOM_BAR_SECTION_IDS] };
  const { bar, overflow } = bottomBarLayout(prefs, "usage");
  assert.deepEqual(bar, []);
  assert.deepEqual(overflow, ["usage"]);
  // A current section already in the bar or overflow is not duplicated.
  const shown = bottomBarLayout(parseBottomBarPrefs(null), "pulls");
  assert.equal(shown.overflow.filter((id) => id === "pulls").length, 1);
  assert.deepEqual(bottomBarLayout(parseBottomBarPrefs(null), "settings").overflow, [
    "notes",
    "projects",
    "pulls",
    "schedules",
    "activity",
    "usage",
    "sessions",
  ]);
});
