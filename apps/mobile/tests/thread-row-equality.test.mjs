import assert from "node:assert/strict";
import test from "node:test";
import { sameThreadRowShown, threadRowShown } from "../src/state/threadRowEquality.ts";

const thread = (id) => ({ id });
const shown = (row, ctx = {}) =>
  threadRowShown({
    row,
    variant: ctx.variant ?? "list",
    query: ctx.query,
    showProject: ctx.showProject,
    selected: ctx.activeId === row.thread.id,
    projectName: ctx.projectName?.(row.thread) ?? "Project",
    compareLabel: ctx.compareLabel?.(row.thread),
    machine: ctx.machine ? ctx.machine(row.thread.id) : { machineId: "m1", name: "Desk", offline: false, showGlyph: true },
    working: ctx.working?.(row.thread.id) ?? false,
  });
const row = (id, extra = {}) => ({ thread: thread(id), depth: 0, childCount: 0, open: false, child: false, ...extra });

test("a rebuilt context with the same shown values renders zero mounted rows", () => {
  const rows = [row("a"), row("b"), row("c")];
  const before = rows.map((r) => shown(r, { activeId: "a", projectName: () => "Koko" }));
  // A fresh context object, fresh row objects, fresh closures: nothing shown changed.
  const after = rows.map((r) => shown({ ...r }, { activeId: "a", projectName: () => "Koko" }));
  const renders = after.filter((next, i) => !sameThreadRowShown(before[i], next)).length;
  assert.equal(renders, 0);
});

test("a shown-field change renders only that row", () => {
  const rows = [row("a"), row("b"), row("c")];
  const before = rows.map((r) => shown(r));
  const after = rows.map((r) => shown({ ...r }, { working: (id) => id === "b" }));
  const rendered = after.flatMap((next, i) => (sameThreadRowShown(before[i], next) ? [] : [rows[i].thread.id]));
  assert.deepEqual(rendered, ["b"]);
});

test("every shown field breaks equality on its own", () => {
  const baseRow = row("a", { childCount: 2, open: true });
  const base = shown(baseRow);
  const variants = [
    shown({ ...baseRow, thread: thread("a") }),
    shown({ ...baseRow, depth: 1 }),
    shown({ ...baseRow, childCount: 3 }),
    shown({ ...baseRow, open: false }),
    shown({ ...baseRow, child: true }),
    shown(baseRow, { variant: "sidebar" }),
    shown(baseRow, { query: "fix" }),
    shown(baseRow, { showProject: true }),
    shown(baseRow, { activeId: "a" }),
    shown(baseRow, { projectName: () => "Other" }),
    shown(baseRow, { compareLabel: () => "Compare 1 of 3" }),
    shown(baseRow, {
      machine: () => ({ machineId: "m2", name: "Desk", offline: false, showGlyph: true }),
    }),
    shown(baseRow, {
      machine: () => ({ machineId: "m1", name: "Laptop", offline: false, showGlyph: true }),
    }),
    shown(baseRow, {
      machine: () => ({ machineId: "m1", name: "Desk", offline: true, showGlyph: true }),
    }),
    shown(baseRow, {
      machine: () => ({ machineId: "m1", name: "Desk", offline: false, showGlyph: false }),
    }),
    shown(baseRow, { working: () => true }),
  ];
  // The first variant keeps the same thread id in a new object: a changed thread renders.
  for (const variant of variants) assert.equal(sameThreadRowShown(base, variant), false);
});
