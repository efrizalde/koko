import assert from "node:assert/strict";
import test from "node:test";
import { silenceNotice } from "../src/silence.ts";

test("a turn says nothing about silence until a minute has passed", () => {
  assert.equal(silenceNotice(59_000, "Claude"), null);
  assert.equal(silenceNotice(60_000, "Claude"), "No response from Claude for 60 s");
  assert.equal(silenceNotice(119_900, "Codex"), "No response from Codex for 119 s");
  assert.equal(silenceNotice(409_000, "Claude"), "No response from Claude for 6 min");
  assert.equal(silenceNotice(59 * 60_000, "Claude"), "No response from Claude for 59 min");
  assert.equal(silenceNotice(60 * 60_000, "Claude"), "No response from Claude for 1 h");
  assert.equal(silenceNotice(65 * 60_000, "Codex"), "No response from Codex for 1 h 5 min");
  assert.equal(silenceNotice(120 * 60_000, "Claude"), "No response from Claude for 2 h");
  assert.equal(silenceNotice(Number.NaN, "Claude"), null);
});
