import assert from "node:assert/strict";
import test from "node:test";
import {
  answerValues,
  dismissesKeyboard,
  noteBesidePick,
  noteLabel,
  pickAnswer,
  typeAnswer,
} from "../src/state/questionAnswer.ts";

const single = { multiple: false, custom: true, secret: false };

test("a single choice keeps the picked option and the note together", () => {
  // Writing after picking keeps the option.
  const picked = pickAnswer(single, { selected: [], custom: "" }, ["Grid"]);
  const noted = typeAnswer(single, picked, "collapse under 900 pt");
  assert.deepEqual(noted, { selected: ["Grid"], custom: "collapse under 900 pt", explicitPick: true });
  // Picking after writing keeps the note.
  const written = typeAnswer(single, { selected: [], custom: "" }, "but softer");
  const repicked = pickAnswer(single, written, ["Warm"]);
  assert.deepEqual(repicked, { selected: ["Warm"], custom: "but softer", explicitPick: true });
  // Changing the pick keeps the note, and the send is option first, note second.
  const changed = pickAnswer(single, noted, ["List"]);
  assert.deepEqual(answerValues(single, changed), ["List", "collapse under 900 pt"]);
  assert.deepEqual(answerValues(single, { selected: ["Grid"], custom: "  " }), ["Grid"]);
  assert.deepEqual(answerValues(single, { selected: [], custom: "Do C instead" }), ["Do C instead"]);
});

test("no written answer and secret questions stay exclusive", () => {
  const exact = { multiple: false, custom: false, secret: false };
  const secret = { multiple: false, custom: true, secret: true };
  for (const q of [exact, secret]) {
    assert.equal(noteBesidePick(q), false);
    assert.deepEqual(
      pickAnswer(q, { selected: [], custom: "note" }, ["Grid"]),
      { selected: ["Grid"], custom: "", explicitPick: true },
    );
    assert.deepEqual(
      typeAnswer(q, { selected: ["Grid"], custom: "" }, "note"),
      { selected: [], custom: "note", explicitPick: undefined },
    );
    // Even a stale pair from a kept draft sends the pick alone.
    assert.deepEqual(answerValues(q, { selected: ["Grid"], custom: "note" }), ["Grid"]);
  }
  // A secret answer typed alone still sends, never combined.
  assert.deepEqual(answerValues(secret, { selected: [], custom: "hunter2" }), ["hunter2"]);
});

test("multi-choice is unchanged", () => {
  const multi = { multiple: true, custom: true, secret: false };
  assert.equal(noteBesidePick(multi), false);
  const answer = typeAnswer(multi, { selected: ["A", "B"], custom: "" }, "note");
  assert.deepEqual(answer, { selected: ["A", "B"], custom: "note", explicitPick: undefined });
  assert.deepEqual(pickAnswer(multi, answer, ["A"]), { selected: ["A"], custom: "note", explicitPick: true });
  assert.deepEqual(answerValues(multi, answer), ["A", "B", "note"]);
  assert.deepEqual(answerValues(multi, { selected: ["A"], custom: "" }), ["A"]);
});

test("the note label follows the explicit pick, not the deadline default", () => {
  // An untouched deadline default is selected but never picked: the field
  // still offers the written answer, and typing first answers alone.
  const untouched = { selected: ["Grid"], custom: "" };
  assert.equal(noteLabel(single, untouched), "Or write an answer");
  const typedFirst = typeAnswer(single, untouched, "Do C instead");
  assert.deepEqual(typedFirst.selected, []);
  assert.equal(noteLabel(single, typedFirst), "Or write an answer");
  assert.deepEqual(answerValues(single, typedFirst), ["Do C instead"]);
  // Picking first, even the default itself, makes the note ride beside it.
  const pickedDefault = pickAnswer(single, untouched, ["Grid"]);
  assert.equal(noteLabel(single, pickedDefault), "Add a note");
  const noted = typeAnswer(single, pickedDefault, "collapse under 900 pt");
  assert.equal(noteLabel(single, noted), "Add a note");
  assert.deepEqual(answerValues(single, noted), ["Grid", "collapse under 900 pt"]);
  // No pick at all keeps the written-answer offer.
  assert.equal(noteLabel(single, { selected: [], custom: "" }), "Or write an answer");
});

test("multi-choice with a pick labels the field as a note", () => {
  const multi = { multiple: true, custom: true, secret: false };
  assert.equal(noteLabel(multi, { selected: [], custom: "" }), "Or write an answer");
  assert.equal(noteLabel(multi, { selected: ["A"], custom: "" }), "Add a note");
  assert.equal(
    noteLabel(multi, pickAnswer(multi, { selected: [], custom: "" }, ["A", "B"])),
    "Add a note",
  );
});

test("typing after a secret pick keeps the keyboard", () => {
  const secret = { multiple: false, custom: true, secret: true };
  const picked = pickAnswer(secret, { selected: [], custom: "" }, ["Grid"]);
  assert.equal(dismissesKeyboard("pick"), true);
  // The first typed character drops the exclusive pick and explicitPick
  // stays true, but the change came from typing, so no dismiss.
  const typed = typeAnswer(secret, picked, "h");
  assert.deepEqual(typed, { selected: [], custom: "h", explicitPick: true });
  assert.equal(dismissesKeyboard("type"), false);
  assert.equal(noteLabel(secret, typed), "Or write an answer");
  assert.deepEqual(answerValues(secret, typed), ["h"]);
  // Typing a note beside a kept pick keeps the keyboard too.
  const noted = typeAnswer(single, pickAnswer(single, { selected: [], custom: "" }, ["Grid"]), "note");
  assert.equal(dismissesKeyboard("type"), false);
  assert.equal(noteLabel(single, noted), "Add a note");
  assert.deepEqual(answerValues(single, noted), ["Grid", "note"]);
});
