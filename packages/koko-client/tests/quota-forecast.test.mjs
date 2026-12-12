import assert from "node:assert/strict";
import test from "node:test";
import { exhaustedNote, forecastPools, poolBasisLabel, poolLevelLabel, unlockLabel, useBeforeResetLabel, waveLabel } from "../src/quotaForecast.ts";

const now = Date.UTC(2026, 11, 12, 8, 0, 0);
const inHours = (h) => now / 1000 + h * 3600;
const member = (over = {}) => ({ used_percent: 40, share: 0.5, capacity: "assumed", exhausted: false, ...over });
const pool = (over = {}) => ({ provider: "codex", window: "Weekly", window_minutes: 10080, short: false, remaining_percent: 52.4, estimated: true, members: [member(), member()], ...over });

test("an estimated level always reads as an estimate", () => {
  assert.equal(poolLevelLabel(pool()), "About 52% left across 2 accounts");
  assert.equal(poolLevelLabel(pool({ estimated: false, members: [member({ capacity: "measured" })] })), "52% left on 1 account");
  assert.equal(poolBasisLabel(pool()), "Estimate: each account weighted the same");
  assert.equal(poolBasisLabel(pool({ members: [member({ capacity: "plan" }), member()] })), "Estimate: weighted by plan size");
  assert.equal(poolBasisLabel(pool({ estimated: false })), "Weighted by measured capacity");
});

test("waves and the unlock countdown give levels, not amounts", () => {
  const wave = { at: inHours(2) + 600, accounts: ["codex:a", "codex:b"], remaining_before: 55, remaining_after: 95 };
  assert.equal(waveLabel(wave, pool(), now), "In 2h 10m, 2 accounts reset: about 55% → about 95%");
  assert.equal(waveLabel({ ...wave, accounts: ["codex:a"] }, pool({ estimated: false }), now), "In 2h 10m, 1 account resets: 55% → 95%");
  const unlock = { at: inHours(1), remaining_after: 50, cycle_window: "Weekly", cycle_remaining: 45 };
  assert.equal(unlockLabel(unlock, pool(), now), "Opens in 1h 0m at about 50% · Weekly still has about 45% left");
});

test("only pools across accounts, or with a countdown, get a pooled line", () => {
  const single = pool({ members: [member()] });
  const unlocked = pool({ members: [member()], unlock: { at: inHours(1), remaining_after: 100, cycle_window: "Weekly", cycle_remaining: 10 } });
  assert.deepEqual(forecastPools({ pools: [single, pool(), unlocked] }), [pool(), unlocked]);
  assert.deepEqual(forecastPools(undefined), []);
});

test("a spent window waits for its reset", () => {
  assert.equal(exhaustedNote(pool()), null);
  assert.equal(exhaustedNote(pool({ members: [member({ exhausted: true }), member()] })), "1 account is used up until its reset; retrying won't bring it back sooner.");
});

test("the use-before-reset hint names at most three windows", () => {
  const hint = (key, h) => ({ provider: "codex", account_key: key, window: "Weekly", resets_at: inHours(h), unused_percent: 67.7 });
  const hints = [hint("a", 2), hint("b", 6), hint("c", 12), hint("d", 20)];
  assert.equal(
    useBeforeResetLabel(hints, (h) => h.account_key, now),
    "Use it before it resets: a Weekly resets in 2h 0m with about 68% unused; b Weekly resets in 6h 0m with about 68% unused; c Weekly resets in 12h 0m with about 68% unused.",
  );
  assert.equal(useBeforeResetLabel([], () => "", now), null);
});
