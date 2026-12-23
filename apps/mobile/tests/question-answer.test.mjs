import assert from "node:assert/strict";
import test from "node:test";
import {
  answerValues,
  noteBesidePick,
  pickAnswer,
  typeAnswer,
} from "../src/state/questionAnswer.ts";

const single = { multiple: false, custom: true, secret: false };

test("a single choice keeps the picked option and the note together", () => {
  // Writing after picking keeps the option.
  const picked = pickAnswer(single, { selected: [], custom: "" }, ["Grid"]);
  const noted = typeAnswer(single, picked, "collapse under 900 pt");
  assert.deepEqual(noted, { selected: ["Grid"], custom: "collapse under 900 pt" });
  // Picking after writing keeps the note.
  const written = typeAnswer(single, { selected: [], custom: "" }, "but softer");
  const repicked = pickAnswer(single, written, ["Warm"]);
  assert.deepEqual(repicked, { selected: ["Warm"], custom: "but softer" });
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
      { selected: ["Grid"], custom: "" },
    );
    assert.deepEqual(
      typeAnswer(q, { selected: ["Grid"], custom: "" }, "note"),
      { selected: [], custom: "note" },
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
  assert.deepEqual(answer, { selected: ["A", "B"], custom: "note" });
  assert.deepEqual(pickAnswer(multi, answer, ["A"]), { selected: ["A"], custom: "note" });
  assert.deepEqual(answerValues(multi, answer), ["A", "B", "note"]);
  assert.deepEqual(answerValues(multi, { selected: ["A"], custom: "" }), ["A"]);
});
