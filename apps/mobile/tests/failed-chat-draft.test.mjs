import assert from "node:assert/strict";
import test from "node:test";
import { createFirstMessageEdit } from "../src/state/failedChatDraftModel.ts";

test("Edit on the failure banner makes the next send replace the first message, once", () => {
  const edit = createFirstMessageEdit();
  assert.equal(edit.take(), false, "without Edit, a send is a follow-up");
  edit.begin();
  edit.typed("fix the build, then run the tests");
  assert.equal(edit.take(), true);
  assert.equal(edit.take(), false, "the send after that is a follow-up again");
});

test("clearing the composer after Edit drops the edit: the next send is a follow-up (#558)", () => {
  const edit = createFirstMessageEdit();
  edit.begin();
  edit.typed("fix the build");
  edit.typed("");
  edit.typed("actually, a different question");
  assert.equal(edit.active, false);
  assert.equal(edit.take(), false);
});

test("typing without Edit never starts an edit", () => {
  const edit = createFirstMessageEdit();
  edit.typed("hello");
  edit.typed("");
  assert.equal(edit.take(), false);
});

test("a reachable other machine starts optimistically, so a failed start keeps its chat and Retry (#558)", async () => {
  const { readFile } = await import("node:fs/promises");
  const screen = await readFile(new URL("../app/new-thread.tsx", import.meta.url), "utf8");
  const runtime = await readFile(new URL("../src/state/runtime.ts", import.meta.url), "utf8");
  // Only an older daemon (which ignores our thread id) is awaited; being on
  // another machine no longer drops a failed start back to the draft.
  assert.match(screen, /if \(!supportsOptimisticCreate\(chosenMachine\?\.machineId\)\)/);
  assert.doesNotMatch(screen, /chosenMachine \|\| !supportsOptimisticCreate/);
  assert.match(runtime, /export function supportsOptimisticCreate\(machineId\?: MachineId\)/);
  assert.match(runtime, /hub\.set\.connection\(machineId\)\?\.info\?\.version/);
});
