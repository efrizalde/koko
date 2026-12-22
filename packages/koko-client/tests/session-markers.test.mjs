import test from "node:test"
import assert from "node:assert/strict"
import { applyEvent, emptyThreadState, groupTurns, settingsChangeParts, settingsChangeText } from "../src/transcript.ts"

const AT = "2026-11-29T10:00:00Z"
const USAGE = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }
const claude = { kind: "claude-code", instance: "default" }
const text = (t) => ({ parts: [{ type: "text", text: t }] })

function fold(events, state = emptyThreadState()) {
  for (const event of events) state = applyEvent(state, { at: AT, turn_id: null, ...event })
  return state
}

test("a clear and a settings change are lines after the turn they followed, once each", () => {
  const events = [
    { seq: 1, turn_id: "t1", kind: "turn_started", message_id: "m1", message: text("one") },
    { seq: 2, turn_id: "t1", kind: "turn_completed", stop_reason: "completed", usage: USAGE, cost_usd: null, duration_ms: 1 },
    { seq: 3, kind: "session_cleared", previous_session_id: "a", provider: claude },
    { seq: 4, kind: "turn_settings_changed", provider: claude, model: "claude-opus-5-5", effort: "high", previous_model: null, previous_effort: null },
    { seq: 5, turn_id: "t2", kind: "turn_started", message_id: "m2", message: text("two") },
  ]
  const state = fold(events)
  // Replaying the same events (a reconnect) adds nothing.
  const again = fold(events, state)
  const [first, second] = groupTurns(again.blocks)
  assert.deepEqual(first.markers.map((block) => block.kind), ["session_cleared", "settings_changed"])
  assert.equal(first.work.length, 0, "the lines are not the turn's work")
  assert.equal(second.markers, undefined)
})

test("the settings line shows what changed, before → after", () => {
  const name = (model) => ({ "claude-opus-5-5": "Opus 5.5", "claude-sonnet-5-5": "Sonnet 5.5" })[model] ?? model
  const effort = (value) => value[0].toUpperCase() + value.slice(1)
  const change = (patch) => ({ provider: claude, model: "claude-opus-5-5", effort: "high", previousModel: "claude-sonnet-5-5", previousEffort: "high", ...patch })
  assert.equal(settingsChangeText(change({}), name, effort), "Sonnet 5.5 → Opus 5.5")
  assert.equal(settingsChangeText(change({ previousEffort: "medium" }), name, effort), "Sonnet 5.5 · Medium → Opus 5.5 · High")
  assert.equal(settingsChangeText(change({ previousModel: null, previousEffort: null }), name, effort), "Default model · Default → Opus 5.5 · High")
  assert.equal(settingsChangeText(change({ previousModel: "claude-opus-5-5", previousEffort: "medium" }), name, effort), "Effort: Medium → High")
  assert.equal(settingsChangeText(change({ previousModel: "claude-opus-5-5", effort: null }), name, effort), "Effort: High → Default")
  assert.deepEqual(settingsChangeParts(change({}), name, effort), { before: "Sonnet 5.5", after: "Opus 5.5" })
})
