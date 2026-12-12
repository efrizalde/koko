// The recap view model both clients render from: states and the freshness label.
import test from "node:test";
import assert from "node:assert/strict";
import { recapMetaLabel, recapView } from "../src/recap.ts";

const recap = {
  text: "## Objective\nShip it.",
  generated_at: "2026-12-12T00:41:00Z",
  through_turn_id: "00000000-0000-7000-8000-000000000001",
  through_seq: 42,
  turn_count: 14,
  stale: false,
};

test("loading before the first read settles", () => {
  assert.deepEqual(recapView(null), { kind: "loading" });
});

test("a failed read is unavailable, not empty", () => {
  assert.deepEqual(recapView("failed"), { kind: "unavailable" });
});

test("no recap yet is the empty state, carrying generation and error", () => {
  assert.deepEqual(recapView({}), { kind: "empty", generating: false, error: null });
  assert.deepEqual(recapView({ generating: true }), { kind: "empty", generating: true, error: null });
  assert.deepEqual(recapView({ error: "Finish a turn first, then generate a recap." }), {
    kind: "empty",
    generating: false,
    error: "Finish a turn first, then generate a recap.",
  });
});

test("a cached recap stays readable while regenerating or after a failure", () => {
  assert.deepEqual(recapView({ recap }), { kind: "ready", generating: false, error: null });
  assert.deepEqual(recapView({ recap, generating: true }), { kind: "ready", generating: true, error: null });
  assert.deepEqual(recapView({ recap, error: "Recap generation failed: offline" }), {
    kind: "ready",
    generating: false,
    error: "Recap generation failed: offline",
  });
});

test("a blank error string reads as no error", () => {
  assert.deepEqual(recapView({ recap, error: "  " }), { kind: "ready", generating: false, error: null });
});

test("the freshness label names the generation time and the coverage turn", () => {
  const label = recapMetaLabel("2026-12-12T00:41:00Z", 14);
  assert.ok(label.startsWith("Generated "));
  assert.ok(label.endsWith("through turn 14"));
});

test("an unparseable time still names the coverage turn", () => {
  assert.equal(recapMetaLabel("not-a-date", 1), "Generated · through turn 1");
});
