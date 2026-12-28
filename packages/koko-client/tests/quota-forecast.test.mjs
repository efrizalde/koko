import assert from "node:assert/strict";
import test from "node:test";
import { exhaustedNote, forecastPools, forecastProviders, headlineLabel, headlineNextLabel, providerPools, poolBasisLabel, poolLevelLabel, unlockLabel, useBeforeResetLabel, waveLabel } from "../src/quotaForecast.ts";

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

test("model views split only where the daemon found the readings differ", () => {
  const all = pool({ provider: "claude-code", window: "This week" });
  const opus = pool({ provider: "claude-code", window: "Opus this week", scope: "Opus", remaining_percent: 20 });
  const cursorAll = pool({ provider: "cursor", window: "Overall", window_minutes: 43200 });
  const cursorAuto = pool({ provider: "cursor", window: "Auto + Composer", window_minutes: 43200, scope: "Auto + Composer" });
  const gemini = pool({ provider: "antigravity", window: "Gemini · Weekly", scope: "Gemini" });
  const claudeFamily = pool({ provider: "antigravity", window: "Claude · Weekly", scope: "Claude" });
  const [claude, cursor, antigravity] = forecastProviders({ pools: [all, opus, cursorAll, cursorAuto, gemini, claudeFamily], split_views: ["claude-code"] });
  assert.equal(claude.split, true);
  assert.deepEqual(providerPools(claude, "all_models"), [all]);
  assert.deepEqual(providerPools(claude, "by_model"), [opus]);
  assert.equal(cursor.split, false);
  assert.deepEqual(providerPools(cursor, "by_model"), [cursorAll], "matching model readings fold away");
  assert.deepEqual(providerPools(antigravity, "all_models"), [claudeFamily, gemini], "with no all-models reading the model pools show, by model");
});

test("the headline names the pool with the most left and its next wave", () => {
  const headline = { provider: "antigravity", window: "Claude · Weekly", window_minutes: 10080, scope: "Claude", remaining_percent: 60, estimated: true, accounts: 2, pools_compared: 2, waves: [{ at: inHours(3), accounts: ["a"], remaining_before: 60, remaining_after: 95 }] };
  assert.equal(headlineLabel(headline), "Most left: Claude, about 60% across 2 accounts");
  assert.equal(headlineNextLabel(headline, now), "In 3h 0m, 1 account resets: about 60% → about 95%");
  const [only] = forecastProviders({ pools: [], headlines: [headline, { ...headline, provider: "codex", accounts: 1, pools_compared: 1 }] });
  assert.equal(only.provider, "antigravity", "one pool on one account needs no headline");
});

test("unreadable numbers get no forecast line", () => {
  // A NaN level slips past the percent clamp, an endless unlock counts down
  // from forever, and a pool across no accounts has nothing to pool.
  assert.deepEqual(forecastPools({ pools: [pool({ remaining_percent: Number.NaN }), pool({ remaining_percent: Number.POSITIVE_INFINITY }), pool({ members: [] })] }), []);
  const single = pool({ members: [member()], unlock: { at: Number.POSITIVE_INFINITY, remaining_after: 100, cycle_window: "Weekly", cycle_remaining: 10 } });
  assert.deepEqual(forecastPools({ pools: [single] }), [], "a lone pool whose only countdown is unreadable shows nothing");
  const wave = { at: inHours(2), accounts: ["a"], remaining_before: 55, remaining_after: 95 };
  const [kept] = forecastPools({ pools: [pool({ unlock: { at: Number.NaN, remaining_after: 50, cycle_window: "Weekly", cycle_remaining: 45 }, waves: [{ ...wave, at: Number.NaN }, { ...wave, accounts: [] }, wave] })] });
  assert.equal(kept.unlock, undefined);
  assert.deepEqual(kept.waves, [wave], "readable waves stay, unreadable ones drop");
  const headline = { provider: "codex", window: "Weekly", window_minutes: 10080, remaining_percent: 60, estimated: true, accounts: 2, pools_compared: 2 };
  assert.deepEqual(forecastProviders({ pools: [], headlines: [{ ...headline, remaining_percent: Number.NaN }, { ...headline, accounts: 0, pools_compared: 3 }, { ...headline, accounts: 1.5 }] }), []);
  assert.equal(headlineNextLabel({ ...headline, waves: [{ ...wave, remaining_after: Number.NaN }] }, now), null);
});

test("a stale or unreadable use-before-reset hint drops out", () => {
  const hint = (key, h, unused = 67.7) => ({ provider: "codex", account_key: key, window: "Weekly", resets_at: inHours(h), unused_percent: unused });
  // The reset already passed, so "resets in 1m" would be a lie; the NaN hint
  // says nothing either. The readable fourth hint takes the third place,
  // and an over-full unused share clamps like every other percent here.
  const hints = [hint("stale", -2), hint("a", 2), hint("nan", Number.NaN), hint("b", 6, 140)];
  assert.equal(
    useBeforeResetLabel(hints, (h) => h.account_key, now),
    "Use it before it resets: a Weekly resets in 2h 0m with about 68% unused; b Weekly resets in 6h 0m with about 100% unused.",
  );
  assert.equal(useBeforeResetLabel([hint("stale", -1)], (h) => h.account_key, now), null);
  assert.equal(useBeforeResetLabel([hint("a", 2, Number.NaN)], (h) => h.account_key, now), null);
});

test("an unreadable all-models pool does not fold a readable scoped pool away", () => {
  const scoped = pool({ scope: "Opus", remaining_percent: 20 });
  const [kept] = forecastProviders({ pools: [pool({ remaining_percent: Number.NaN }), scoped] });
  assert.deepEqual(kept.byModel, [scoped], "no split view, but the scoped pool is the only readable line");
  assert.deepEqual(kept.allModels, []);
  const [keptEmpty] = forecastProviders({ pools: [pool({ members: [] }), scoped] });
  assert.deepEqual(keptEmpty.byModel, [scoped]);
  // A readable single-account all-models pool gets no pooled line itself,
  // yet it still folds matching scoped pools away as before.
  assert.deepEqual(forecastProviders({ pools: [pool({ members: [member()] }), scoped] }), []);
});
