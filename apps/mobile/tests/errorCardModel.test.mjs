import assert from "node:assert/strict";
import test from "node:test";
import { limitPanelActive, recoveryTimeLabel, trailingLimitErrorId, waitingUntil } from "../src/state/errorCardModel.ts";

const end = (id, error) => ({ id, kind: "turn_end", error });

test("only the trailing limit failure is the duplicate; earlier history stays", () => {
  const blocks = [end("old", "rate limit"), { id: "u", kind: "user" }, end("new", "quota exceeded")];
  assert.equal(trailingLimitErrorId(blocks), "new");
});

test("a newer turn means the old failure is history, not a duplicate", () => {
  const blocks = [end("old", "quota exceeded"), { id: "u", kind: "user" }];
  assert.equal(trailingLimitErrorId(blocks), null);
});

test("ordinary errors are never suppressed", () => {
  assert.equal(trailingLimitErrorId([end("x", "connection reset")]), null);
});

test("a limit problem with no error text is still the duplicate", () => {
  assert.equal(
    trailingLimitErrorId([{ id: "new", kind: "turn_end", error: null, problem: { kind: "quota" } }]),
    "new",
  );
  assert.equal(
    trailingLimitErrorId([{ id: "new", kind: "turn_end", error: "", problem: { kind: "rate_limit" } }]),
    "new",
  );
  assert.equal(
    trailingLimitErrorId([{ id: "new", kind: "turn_end", error: null, problem: { kind: "connection" } }]),
    null,
  );
});

test("waiting state and local recovery label", () => {
  const now = new Date("2026-12-17T10:00:00");
  const until = waitingUntil({ waiting_until: "2026-12-17T15:00:00" }, now.getTime());
  assert.ok(until);
  assert.match(recoveryTimeLabel(until, now), /today at/);
  assert.equal(waitingUntil({ waiting_until: "2026-12-17T09:00:00" }, now.getTime()), null);
  assert.equal(limitPanelActive({ quota_limited: true }, now.getTime()), true);
  assert.equal(limitPanelActive({}, now.getTime()), false);
});

test("recovery label names the day a weekly limit resets", () => {
  const now = new Date("2026-12-17T10:00:00");
  assert.match(recoveryTimeLabel(new Date("2026-12-18T15:00:00"), now), /^tomorrow at /);
  const insideWeek = recoveryTimeLabel(new Date("2026-12-23T15:00:00"), now);
  assert.doesNotMatch(insideWeek, /^(today|tomorrow|on) /);
  // Seven days out shares today's weekday, so the date itself is named.
  assert.match(recoveryTimeLabel(new Date("2026-12-24T15:00:00"), now), /^on .*24.* at /);
  assert.match(recoveryTimeLabel(new Date("2027-01-05T15:00:00"), now), /^on .*2027.* at /);
});
