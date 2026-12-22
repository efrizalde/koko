import assert from "node:assert/strict";
import test from "node:test";
import {
  chatRoots,
  foldersChipLabel,
  harnessTakesRoots,
  reachableRoots,
  rootPick,
  rootsChoiceFor,
  rootsChoiceIsDefault,
  rootsCreateParams,
  setRootPick,
  ROOTS_COPY,
} from "../src/projectRoots.ts";

const root = (id, alias, access, status = "ok") => ({ id, alias, path: `/work/${alias}`, access, status });
const project = {
  id: "p1",
  roots: [root("r1", "api", "read_write"), root("r2", "specs", "read_only"), root("r3", "gone", "read_write", "missing")],
};
const local = { kind: "claude-code", fullAccess: false, worktree: false };

test("an untouched choice is the daemon default and sends nothing", () => {
  const choice = rootsChoiceFor(null, "p1");
  assert.deepEqual(reachableRoots(project).map((r) => r.id), ["r1", "r2"]);
  assert.equal(rootsChoiceIsDefault(project, choice), true);
  assert.deepEqual(rootsCreateParams(project, choice), {});
  assert.deepEqual(chatRoots(project, choice, local).map((e) => [e.root.alias, e.access]), [["api", "read_write"], ["specs", "read_only"]]);
  assert.equal(foldersChipLabel(chatRoots(project, choice, local)), "Main + 2 folders");
});

test("a pick narrows or leaves out a folder but never widens it", () => {
  let choice = rootsChoiceFor(null, "p1");
  choice = setRootPick(choice, project.roots[1], "read_write");
  assert.equal(rootPick(project.roots[1], choice), "read_only", "a read-only folder stays read-only");
  assert.equal(rootsChoiceIsDefault(project, choice), true, "a no-op pick is not a change");

  choice = setRootPick(choice, project.roots[0], "read_only");
  choice = setRootPick(choice, project.roots[1], "off");
  assert.deepEqual(rootsCreateParams(project, choice), { roots: [{ root_id: "r1", access: "read_only" }] });
  assert.equal(foldersChipLabel(chatRoots(project, choice, local)), "Main + api");

  choice = setRootPick(choice, project.roots[0], "off");
  assert.deepEqual(rootsCreateParams(project, choice), { roots: [] }, "only the main folder");
  assert.equal(foldersChipLabel(chatRoots(project, choice, local)), "Main only");
});

test("a stored pick follows a project that later narrowed the folder", () => {
  const choice = { projectId: "p1", picks: { r1: "read_write" } };
  const narrowed = { ...project, roots: [root("r1", "api", "read_only")] };
  assert.equal(rootPick(narrowed.roots[0], choice), "read_only");
});

test("a choice for another project is not reused", () => {
  const other = { projectId: "p2", picks: { r1: "off" } };
  assert.deepEqual(rootsChoiceFor(other, "p1"), { projectId: "p1", picks: {} });
});

test("the chat shows what the harness, mode and worktree will really give", () => {
  const choice = rootsChoiceFor(null, "p1");
  assert.equal(harnessTakesRoots("cursor"), false);
  const cursor = chatRoots(project, choice, { ...local, kind: "cursor" });
  assert.ok(cursor.every((e) => e.note === ROOTS_COPY.harness));
  assert.equal(foldersChipLabel(cursor), "Main only");

  const full = chatRoots(project, choice, { ...local, fullAccess: true });
  assert.deepEqual(full.map((e) => e.note), [null, ROOTS_COPY.fullAccess]);
  assert.equal(foldersChipLabel(full), "Main + api");

  const worktree = chatRoots(project, choice, { ...local, worktree: true });
  assert.deepEqual(worktree.map((e) => [e.access, e.note]), [["read_only", ROOTS_COPY.worktree], ["read_only", null]]);
});
