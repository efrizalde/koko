import assert from "node:assert/strict";
import test from "node:test";
import { isSkillTriggerQuery, skillTriggerAt } from "../src/composerTokens.ts";

test("prices and other digit-led amounts never open the skill trigger", () => {
  for (const text of [
    "$20/month",
    "$5-10",
    "$3/1M",
    '$5"',
    "$5*",
    "$5'",
    "$2bn",
    "$20",
    "$1,000",
    "$5.99",
    "$10-$20",
    "$9lives",
    "costs $20/month",
    "a$20",
    "x$review",
    "$review.",
  ])
    assert.equal(skillTriggerAt(text, text.length), null, text);
});

test("a bare dollar opens the full list and letter-led names filter", () => {
  assert.deepEqual(skillTriggerAt("$", 1), { start: 0, query: "" });
  assert.deepEqual(skillTriggerAt("use $", 5), { start: 4, query: "" });
  for (const [text, query] of [
    ["$r", "r"],
    ["$review", "review"],
    ["$Review", "Review"],
    ["$my-skill_2", "my-skill_2"],
    ["$ns:skill", "ns:skill"],
  ])
    assert.deepEqual(skillTriggerAt(text, text.length), { start: 0, query }, text);
  assert.deepEqual(skillTriggerAt("use $review then", 11), { start: 4, query: "review" });
});

test("the query rule is empty or letter-led name characters", () => {
  for (const query of ["", "a", "Abc-9_x:y"]) assert.equal(isSkillTriggerQuery(query), true, query);
  for (const query of ["9", "9a", "a/b", "a.b", "a b", "a$", "_a", "-a", ":a"])
    assert.equal(isSkillTriggerQuery(query), false, query);
});
