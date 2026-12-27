// The in-thread pull request card speaks its whole summary in one line, review
// word included while the pull request is open and not a draft.
import assert from "node:assert/strict";
import test from "node:test";
import {
  getPrCardRead,
  invalidatePrCardRead,
  prCardDestination,
  prCardKey,
  prCardLabel,
  prCardReadGeneration,
  prReviewWord,
  setPrCardRead,
  subscribePrCardReads,
} from "../src/state/prLinkCardModel.ts";

const base = { number: 42, title: "Fix the thing", stateWord: "Open", checksLabel: "Checks passing", open: true };

test("review words cover the three decisions and nothing else", () => {
  assert.equal(prReviewWord("APPROVED"), "Approved");
  assert.equal(prReviewWord("changes_requested"), "Changes requested");
  assert.equal(prReviewWord("REVIEW_REQUIRED"), "Needs review");
  assert.equal(prReviewWord(undefined), undefined);
  assert.equal(prReviewWord(""), undefined);
});

test("the label reads number, title, state, checks, then the review word", () => {
  assert.equal(
    prCardLabel({ ...base, reviewDecision: "APPROVED" }),
    "#42, Fix the thing, Open, Checks passing, Approved, Open on GitHub",
  );
  assert.equal(
    prCardLabel({ ...base, reviewDecision: "REVIEW_REQUIRED" }),
    "#42, Fix the thing, Open, Checks passing, Needs review, Open on GitHub",
  );
});

test("drafts and closed pull requests leave checks and review out", () => {
  assert.equal(
    prCardLabel({ ...base, isDraft: true, reviewDecision: "APPROVED" }),
    "#42, Fix the thing, Open, Checks passing, Open on GitHub",
  );
  assert.equal(
    prCardLabel({ ...base, open: false, stateWord: "Merged", reviewDecision: "APPROVED" }),
    "#42, Fix the thing, Merged, Open on GitHub",
  );
});

test("before the pull request loads, the label still names it", () => {
  assert.equal(
    prCardLabel({ number: 42, title: "acme/app", open: false }),
    "#42, acme/app, Open on GitHub",
  );
});

test("the glyph, label, and hint name where a tap lands in both states", () => {
  assert.deepEqual(prCardDestination(true), {
    icon: "chevron.right",
    label: "Open pull request",
    hint: "Opens the pull request page here. Long-press for Copy link and Open in browser",
  });
  assert.deepEqual(prCardDestination(false), {
    icon: "arrow.up.right",
    label: "Open on GitHub",
    hint: "Opens on GitHub in your browser. Long-press for Copy link and Open in browser",
  });
  assert.equal(
    prCardLabel({ ...base, reviewDecision: "APPROVED", opensHere: true }),
    "#42, Fix the thing, Open, Checks passing, Approved, Open pull request",
  );
  assert.equal(
    prCardLabel({ ...base, reviewDecision: "APPROVED", opensHere: false }),
    "#42, Fix the thing, Open, Checks passing, Approved, Open on GitHub",
  );
});

test("invalidating a card read drops it, wakes subscribers, and leaves other cards alone", () => {
  const key = prCardKey("Acme/App", 7);
  const other = prCardKey("acme/app", 8);
  assert.equal(key, "acme/app#7");
  assert.equal(setPrCardRead(key, { state: "OPEN", is_draft: true }, prCardReadGeneration(key)), true);
  assert.equal(setPrCardRead(other, { state: "OPEN" }, prCardReadGeneration(other)), true);
  let wakes = 0;
  const unsubscribe = subscribePrCardReads(() => wakes++);
  invalidatePrCardRead(key);
  unsubscribe();
  assert.equal(wakes, 1);
  assert.equal(getPrCardRead(key), undefined);
  assert.deepEqual(getPrCardRead(other), { state: "OPEN" });
  // The re-read after a merge or ready-for-review settles the card.
  assert.equal(setPrCardRead(key, { state: "MERGED" }, prCardReadGeneration(key)), true);
  assert.deepEqual(getPrCardRead(key), { state: "MERGED" });
});

test("a read in flight during a merge cannot restore the pre-merge snapshot", () => {
  const key = prCardKey("acme/app", 9);
  const startedAt = prCardReadGeneration(key);
  invalidatePrCardRead(key);
  assert.equal(setPrCardRead(key, { state: "OPEN" }, startedAt), false);
  assert.equal(getPrCardRead(key), undefined);
});
