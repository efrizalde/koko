import assert from "node:assert/strict";
import test from "node:test";
import {
  addCandidates,
  aliasProblem,
  applyParams,
  draftChanged,
  draftFromProject,
  moveRoot,
  relocateRoot,
  removeRoot,
  saveBlocker,
  scopeSummary,
  setRootAccess,
  setRootAlias,
  supportsProjectRoots,
  supportsLocateMain,
  supportsProjectRootsLocate,
  withIssues,
  writableCount,
} from "../src/projectRoots.ts";

const project = (roots = [], revision = 0) => ({
  id: "p1",
  name: "Checkout",
  path: "C:\\dev\\web",
  is_git: true,
  brief_in_all_threads: false,
  created_at: "",
  updated_at: "",
  ...(roots.length ? { roots } : {}),
  ...(revision ? { roots_revision: revision } : {}),
});
const target = { hostId: "m1", projectId: "p1" };
const candidate = (path, extra = {}) => ({ path, canonical: path, alias: path.split(/[\\/]/).pop(), ...extra });

test("a legacy project opens an empty draft at revision 0 and saving nothing changes nothing", () => {
  const draft = draftFromProject(project(), "m1");
  assert.deepEqual(draft.rows, []);
  assert.equal(draft.revision, 0);
  assert.equal(draftChanged(draft), false);
  assert.equal(scopeSummary(project()), "1 folder · 1 writable");
});

test("one batch adds Git and plain folders with their default access and dedupes across batches", () => {
  let draft = draftFromProject(project(), "m1");
  draft = addCandidates(draft, target, [
    candidate("D:\\services\\api", { is_git: true, branch: "main", access: "read_write" }),
    candidate("C:\\design\\specs", { access: "read_only" }),
  ]);
  draft = addCandidates(draft, target, [candidate("d:\\services\\API\\")], true);
  assert.deepEqual(draft.rows.map((r) => [r.alias, r.access, r.isGit]), [["api", "read_write", true], ["specs", "read_only", false]]);
  assert.equal(writableCount(draft), 1);
  assert.equal(saveBlocker(draft), null);
  assert.deepEqual(applyParams(draft), {
    project_id: "p1",
    expected_revision: 0,
    roots: [
      { id: null, path: "D:\\services\\api", alias: "api", access: "read_write" },
      { id: null, path: "C:\\design\\specs", alias: "specs", access: "read_only" },
    ],
  });
});

test("a stale answer for another machine or project never lands in the draft", () => {
  const draft = draftFromProject(project(), "m1");
  assert.equal(addCandidates(draft, { hostId: "m2", projectId: "p1" }, [candidate("/x")]), draft);
  assert.equal(addCandidates(draft, { hostId: "m1", projectId: "p2" }, [candidate("/x")]), draft);
});

test("invalid rows stay visible and block Save until removed", () => {
  let draft = draftFromProject(project(), "m1");
  draft = addCandidates(draft, target, [
    candidate("C:\\dev\\web", { problem: { kind: "is_main", message: "main" } }),
    candidate("C:\\other"),
  ]);
  assert.equal(draft.rows.length, 2);
  assert.match(saveBlocker(draft), /Remove the folder/);
  draft = removeRoot(draft, draft.rows[0].key);
  assert.equal(saveBlocker(draft), null);
});

test("aliases must differ ignoring case, and fixing one clears its problem", () => {
  let draft = addCandidates(draftFromProject(project(), "m1"), target, [candidate("/a/api"), candidate("/b/api2")]);
  draft = setRootAlias(draft, draft.rows[1].key, "API");
  assert.match(aliasProblem(draft, draft.rows[1].key), /already called/);
  assert.equal(saveBlocker(draft), "Give each folder a different name.");
  draft = setRootAlias(draft, draft.rows[1].key, "api-b");
  assert.equal(aliasProblem(draft, draft.rows[1].key), null);
  assert.match(aliasProblem(setRootAlias(draft, draft.rows[0].key, "a/b"), draft.rows[0].key), /without/);
});

test("saved folders keep their ids; reorder, access and removal are draft-only until Save", () => {
  const saved = [
    { id: "r1", alias: "api", path: "/srv/api", is_git: true, access: "read_write", status: "ok" },
    { id: "r2", alias: "specs", path: "/design/specs", access: "read_only", status: "missing" },
  ];
  let draft = draftFromProject(project(saved, 4), "m1");
  assert.equal(draft.rows[1].missing, true);
  assert.equal(scopeSummary(project(saved, 4)), "3 folders · 2 writable");
  draft = moveRoot(draft, "r2", -1);
  draft = setRootAccess(draft, "r1", "read_only");
  assert.equal(draftChanged(draft), true);
  const params = applyParams(draft);
  assert.equal(params.expected_revision, 4);
  assert.deepEqual(params.roots.map((r) => [r.id, r.access]), [["r2", "read_only"], ["r1", "read_only"]]);
  // Removing then picking the same saved folder again restores it, not a new id.
  draft = removeRoot(draft, "r1");
  draft = addCandidates(draft, target, [candidate("/srv/api", { existing_root_id: "r1" })]);
  assert.equal(draft.rows[1].id, "r1");
});

test("a rejected save marks the rows the daemon named and keeps the draft", () => {
  let draft = addCandidates(draftFromProject(project(), "m1"), target, [candidate("/a"), candidate("/b")]);
  draft = withIssues(draft, [{ index: 1, problem: { kind: "overlaps", message: "overlaps /a" } }]);
  assert.equal(draft.rows.length, 2);
  assert.equal(draft.rows[1].problem.kind, "overlaps");
  assert.equal(draft.rows[0].problem ?? null, null);
});

test("the editor is offered only to daemons that list the feature", () => {
  assert.equal(supportsProjectRoots(["projects.roots.v1"]), true);
  assert.equal(supportsProjectRoots([]), false);
  assert.equal(supportsProjectRoots(undefined), false);
});

test("Locate keeps the saved id, name and access, and counts as a change", () => {
  const saved = { id: "r1", alias: "api", path: "/old/api", is_git: true, access: "read_only", status: "missing" };
  let draft = draftFromProject(project([saved], 3), "m1");
  assert.equal(draft.rows[0].missing, true);
  draft = relocateRoot(draft, "r1", candidate("/new/api", { is_git: true, branch: "main" }));
  assert.deepEqual(
    draft.rows.map((r) => [r.id, r.alias, r.path, r.access, r.missing, r.branch]),
    [["r1", "api", "/new/api", "read_only", false, "main"]],
  );
  assert.equal(draftChanged(draft), true);
  assert.deepEqual(applyParams(draft).roots, [{ id: "r1", path: "/new/api", alias: "api", access: "read_only" }]);
  assert.equal(supportsProjectRootsLocate(["projects.roots.v1"]), false);
  assert.equal(supportsProjectRootsLocate(["projects.roots.locate.v1"]), true);
  assert.equal(supportsLocateMain(["projects.roots.locate.v1"]), false);
  assert.equal(supportsLocateMain(["projects.roots.locate_main.v1"]), true);
});

test("a Locate target with a problem blocks Save", () => {
  const saved = { id: "r1", alias: "api", path: "/old/api", is_git: true, access: "read_write", status: "missing" };
  const draft = relocateRoot(draftFromProject(project([saved], 1), "m1"), "r1", candidate("/dev/web/sub", { problem: { kind: "inside_main", message: "inside" } }));
  assert.match(saveBlocker(draft), /Remove the folder/);
});
