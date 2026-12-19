import assert from "node:assert/strict";
import test from "node:test";
import { createDraftCarry, createFirstMessageEdit } from "../src/state/failedChatDraftModel.ts";

test("text typed into a failed chat is carried to the id the daemon made it under, once (#558)", () => {
  const carry = createDraftCarry();
  carry.carry("thread-new", "and also check the tests");
  assert.equal(carry.take("thread-old"), undefined);
  assert.equal(carry.take("thread-new"), "and also check the tests");
  assert.equal(carry.take("thread-new"), undefined, "a remount does not restore it twice");
});

test("an empty composer carries nothing", () => {
  const carry = createDraftCarry();
  carry.carry("thread-new", "   \n");
  assert.equal(carry.take("thread-new"), undefined);
});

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
