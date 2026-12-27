// The in-thread pull request card speaks its whole summary in one line, review
// word included while the pull request is open and not a draft.
import assert from "node:assert/strict";
import test from "node:test";
import { prCardDestination, prCardLabel, prReviewWord } from "../src/state/prLinkCardModel.ts";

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
    hint: "Opens on GitHub in your browser. Long-press for Copy link",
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
