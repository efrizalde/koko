// Turn recaps for the attention list (#178): one deterministic line per settled turn.
import assert from "node:assert/strict"
import test from "node:test"

const { turnRecapLine, visibleTurnRecap } = await import("../src/turnRecap.ts")

const recap = (outcome, extra = {}) => ({ turn_id: "t", outcome, at: "2026-12-27T10:00:00Z", ...extra })

test("each outcome reads as its own word, with files and time when known", () => {
  assert.equal(turnRecapLine(recap("completed", { files_changed: 3, duration_ms: 125_000 })), "Done · 3 files · 2m 05s")
  assert.equal(turnRecapLine(recap("waiting", { files_changed: 1, duration_ms: 9_000 })), "Waiting on you · 1 file · 9s")
  assert.equal(turnRecapLine(recap("stopped", { files_changed: 0, duration_ms: 1_000 })), "Stopped · No file changes · 1s")
})

test("a failure with no reply reads from the failure alone, and unknown parts stay out", () => {
  assert.equal(turnRecapLine(recap("failed")), "Failed")
  assert.equal(turnRecapLine(recap("completed", { duration_ms: 3_700_000 })), "Done · 1h 01m")
})

test("a recap shows only while the thread needs attention", () => {
  assert.equal(visibleTurnRecap(recap("completed"), false), null, "opened: cleared")
  assert.equal(visibleTurnRecap(undefined, true), null)
  assert.equal(visibleTurnRecap(recap("failed"), true), "Failed")
})

test("a louder label wins over the recap, so a row shows one quiet label", () => {
  assert.equal(visibleTurnRecap(recap("waiting", { files_changed: 1 }), true, true), null, "pending badge wins")
  assert.equal(visibleTurnRecap(recap("completed"), true, true), null, "snooze wake time wins")
  assert.equal(visibleTurnRecap(recap("completed"), true, false), "Done")
})

test("a nonsensical file count or duration stays out, like an unknown part", () => {
  assert.equal(turnRecapLine(recap("completed", { files_changed: -1, duration_ms: -5 })), "Done")
  assert.equal(turnRecapLine(recap("completed", { files_changed: Number.NaN, duration_ms: Number.NaN })), "Done")
  assert.equal(turnRecapLine(recap("completed", { files_changed: Number.POSITIVE_INFINITY, duration_ms: Number.POSITIVE_INFINITY })), "Done")
  assert.equal(turnRecapLine(recap("completed", { files_changed: 1.5, duration_ms: 9_000 })), "Done · 9s")
})
