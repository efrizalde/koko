import assert from "node:assert/strict";
import test from "node:test";
import {
  applyBranchReadFailure,
  applyBranchReadSuccess,
  beginBranchRead,
  branchSectionView,
  createBranchListState,
  shouldReloadBranchesOnOpen,
} from "../src/state/branchListModel.ts";

const branch = (name) => ({ name });

function readyState() {
  const begun = beginBranchRead(createBranchListState("p1"), "p1");
  return applyBranchReadSuccess(begun.state, begun.state.generation, "p1", [branch("main")], {
    current: "main",
    remembered: "dev",
  });
}

test("starting a read clears previous branches and failure and reports loading only", () => {
  const failed = applyBranchReadFailure(readyState(), readyState().generation, "p1");
  const begun = beginBranchRead(failed, "p1");
  assert.equal(begun.started, true);
  assert.deepEqual(begun.state.branches, []);
  assert.deepEqual(begun.state.defaults, {});
  assert.deepEqual(branchSectionView(begun.state), { label: "Loading branches…", retry: false });
});

test("a failed read reports the could-not-read label with retry, never the empty label", () => {
  const begun = beginBranchRead(createBranchListState("p1"), "p1");
  const failed = applyBranchReadFailure(begun.state, begun.state.generation, "p1");
  assert.deepEqual(branchSectionView(failed), { label: "Could not load branches.", retry: true });
});

test("a successful read with no branches reports the empty label and no retry", () => {
  const begun = beginBranchRead(createBranchListState("p1"), "p1");
  const ready = applyBranchReadSuccess(begun.state, begun.state.generation, "p1", [], {
    current: "main",
  });
  assert.deepEqual(branchSectionView(ready), { label: "No other branches to pick.", retry: false });
});

test("a successful read with branches reports no status row", () => {
  assert.deepEqual(branchSectionView(readyState()), { label: null, retry: false });
});

test("retry from failed goes back to loading and a second start while loading does not stack", () => {
  const begun = beginBranchRead(createBranchListState("p1"), "p1");
  const failed = applyBranchReadFailure(begun.state, begun.state.generation, "p1");
  const retry = beginBranchRead(failed, "p1");
  assert.equal(retry.started, true);
  assert.equal(retry.state.status, "loading");
  const again = beginBranchRead(retry.state, "p1");
  assert.equal(again.started, false);
  assert.equal(again.state, retry.state);
});

test("a late result with a stale generation or another project is ignored", () => {
  const first = beginBranchRead(createBranchListState("p1"), "p1");
  const second = beginBranchRead(first.state, "p2");
  const lateSuccess = applyBranchReadSuccess(
    second.state,
    first.state.generation,
    "p1",
    [branch("stale")],
    { current: "stale" },
  );
  assert.equal(lateSuccess, second.state);
  const lateFailure = applyBranchReadFailure(second.state, second.state.generation, "p1");
  assert.equal(lateFailure, second.state);
});

test("switching project resets to loading with cleared branches and defaults", () => {
  const begun = beginBranchRead(readyState(), "p2");
  assert.equal(begun.started, true);
  assert.equal(begun.state.projectId, "p2");
  assert.equal(begun.state.status, "loading");
  assert.deepEqual(begun.state.branches, []);
  assert.deepEqual(begun.state.defaults, {});
});

test("reopening after failure starts a clean read, reopening while ready does not", () => {
  const begun = beginBranchRead(createBranchListState("p1"), "p1");
  const failed = applyBranchReadFailure(begun.state, begun.state.generation, "p1");
  assert.equal(shouldReloadBranchesOnOpen(failed), true);
  assert.equal(shouldReloadBranchesOnOpen(readyState()), false);
  assert.equal(shouldReloadBranchesOnOpen(begun.state), false);
});
