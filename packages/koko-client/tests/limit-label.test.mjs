import assert from "node:assert/strict";
import test from "node:test";
import { compareLimits, limitFamily, limitIdentityKey, limitLabel, limitSortKey, windowLabel } from "../src/limitLabel.ts";

const limit = (name, window_minutes = null) => ({ name, window_minutes });

test("primary allowances read Session and Weekly in every reported form", () => {
  for (const name of ["five_hour", "5-hour", "Current session", "Primary"]) {
    assert.equal(limitLabel(limit(name, 300)), "Session", name);
  }
  for (const name of ["seven_day", "Weekly", "This week", "Current week (all models)", "Secondary"]) {
    assert.equal(limitLabel(limit(name, 10080)), "Weekly", name);
  }
  assert.equal(windowLabel(limit("five_hour")), "Session");
  assert.equal(windowLabel(limit("seven_day")), "Weekly");
});

test("a model weekly allowance is the model alone", () => {
  assert.equal(limitLabel(limit("Opus this week")), "Opus");
  assert.equal(limitLabel(limit("Sonnet only this week")), "Sonnet");
  assert.equal(limitLabel(limit("Current week (Opus)")), "Opus");
  assert.equal(limitLabel(limit("seven_day_opus")), "Opus");
  assert.equal(limitLabel(limit("Gemini Models · Weekly", 10080)), "Gemini Models");
  assert.equal(limitFamily(limit("Opus this week")), "Opus");
  // The same family's session allowance keeps its window, or the two rows
  // would read alike; the distinguishing name still comes first.
  assert.equal(limitLabel(limit("Gemini Models · 5-hour", 300)), "Gemini Models · Session");
  assert.equal(limitFamily(limit("Gemini Models · 5-hour", 300)), "Gemini Models");
});

test("plan-specific allowances name the plan before the window", () => {
  assert.equal(limitLabel(limit("seven_day_overage_included")), "Overage weekly");
  assert.equal(limitLabel(limit("max_weekly", 10080)), "Max weekly");
  assert.equal(limitLabel(limit("weekly_max", 10080)), "Max weekly");
  assert.equal(limitLabel(limit("pro_five_hour", 300)), "Pro session");
  assert.equal(limitLabel(limit("seven_day_oauth_apps")), "OAuth Apps weekly");
  assert.equal(limitLabel(limit("monthlyCredits")), "Monthly Credits");
});

test("custom labels are untouched, even beside a known window", () => {
  assert.equal(limitLabel(limit("Team budget", 10080)), "Team budget");
  assert.equal(limitLabel(limit("Burst", 300)), "Burst");
  assert.equal(limitLabel(limit("Auto + Composer", 43200)), "Auto + Composer");
  assert.equal(limitLabel(limit("Overall", 43200)), "Overall");
  assert.equal(limitLabel(limit("Included usage", 43200)), "Included usage");
  assert.equal(limitLabel(limit("Team weekly", 10080)), "Team weekly");
});

test("old and new label forms share identity and sort order", () => {
  const pairs = [
    [limit("Current session", 300), limit("Session", 300)],
    [limit("5-hour", 300), limit("five_hour", 300)],
    [limit("This week", 10080), limit("Weekly", 10080)],
    [limit("Opus this week"), limit("Opus", 10080)],
    [limit("Gemini Models · Weekly", 10080), limit("Gemini Models", 10080)],
  ];
  for (const [oldForm, newForm] of pairs) {
    assert.equal(limitIdentityKey(oldForm), limitIdentityKey(newForm));
    assert.equal(limitSortKey(oldForm), limitSortKey(newForm));
    assert.equal(compareLimits(oldForm, newForm), 0);
  }
  const ordered = [limit("Opus this week"), limit("This week", 10080), limit("Current session", 300)]
    .sort(compareLimits)
    .map((entry) => limitLabel(entry));
  assert.deepEqual(ordered, ["Session", "Weekly", "Opus"]);
});
