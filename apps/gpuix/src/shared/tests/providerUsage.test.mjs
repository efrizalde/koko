import assert from "node:assert/strict"
import test from "node:test"
import { limitFamily, limitFillPercent, limitLabel, limitPace, limitPaceTickPercent, limitTone, limitUsageLabel, limitUsageScreenReaderText, normalizeLimitFillMode, resetIn, resetLabel, staleCaption, staleFix, staleReason, windowLabel } from "../lib/providerUsage.ts"

const now = Date.UTC(2026, 10, 19, 15, 0, 0)

test("a limit keeps the models it covers in its name", () => {
  const covered = { name: "Claude and GPT models · 5-hour", used_percent: 0, window_minutes: 300, resets_at: null }
  assert.equal(limitLabel(covered), "Claude and GPT models · Session")
  assert.equal(limitLabel({ ...covered, name: "Gemini Models · Weekly", window_minutes: 10080 }), "Gemini Models")
  assert.equal(limitFamily(covered), "Claude and GPT models")
  assert.equal(windowLabel(covered), "Session")
  // Harnesses that name only the window are unchanged.
  assert.equal(limitLabel({ name: "five_hour", used_percent: 10, window_minutes: 300, resets_at: null }), "Session")
  assert.equal(limitLabel({ name: "5-hour", used_percent: 10, window_minutes: 300, resets_at: null }), "Session")
  assert.equal(limitFamily({ name: "five_hour", used_percent: 10, window_minutes: 300, resets_at: null }), null)
})

test("fill direction flips the bar and its pace tick, never the tone or the words", () => {
  const limit = { name: "five_hour", used_percent: 38, window_minutes: 300, resets_at: now / 1000 + 3 * 3600 }
  assert.equal(limitFillPercent(38, "remaining"), 62)
  assert.equal(limitFillPercent(38, "used"), 38)
  assert.equal(limitPaceTickPercent(60, "remaining"), 60)
  assert.equal(limitPaceTickPercent(60, "used"), 40)
  // Both readings show in either mode, and screen readers hear the same pair.
  assert.equal(limitUsageLabel(limit, now), "38% used · 62% left")
  assert.equal(limitUsageScreenReaderText(limit, now), "38 percent used, 62 percent left")
  // Warning thresholds read the used share, so they trigger identically.
  for (const used of [40, 80, 95]) {
    assert.equal(limitTone(used), used >= 90 ? "critical" : used >= 75 ? "warning" : "normal")
    assert.notEqual(limitFillPercent(used, "used"), limitFillPercent(used, "remaining"))
  }
  // Desktop keeps its remaining-fill start until a choice is saved.
  assert.equal(normalizeLimitFillMode(null, "remaining"), "remaining")
  assert.equal(normalizeLimitFillMode("used", "remaining"), "used")
  // A limit with no current reading keeps saying why, in both modes.
  const reset = { ...limit, resets_at: now / 1000 - 60 }
  assert.equal(limitUsageLabel(reset, now), "Not read since reset")
  assert.equal(limitUsageScreenReaderText(reset, now), "not read since reset")
})

test("no reset time shows no reset line rather than a guess", () => {
  assert.equal(resetIn(null, now), null)
  assert.equal(resetIn(undefined, now), null)
  assert.equal(resetLabel({ resets_at: null, resets_text: "Dec 19, 3:10am (Asia/Jakarta)" }, now), "Resets Dec 19, 3:10am (Asia/Jakarta)", "unread wording shows as given")
  assert.equal(resetLabel({ resets_at: now / 1000 + 130 * 60, resets_text: "ignored" }, now), "Resets in 2h 10m", "a known time wins")
  assert.equal(resetLabel({ resets_at: null, resets_text: "  " }, now), null)
  assert.equal(resetIn(now / 1000 + 130 * 60, now), "Resets in 2h 10m")
  // The pace marker needs a reset time too, so the whole line goes.
  assert.equal(limitPace({ name: "x · 5-hour", used_percent: 0, window_minutes: 300, resets_at: null }, now), null)
})

test("a signed-out Antigravity says to sign in and offers the sign-in action; no other state has a button", () => {
  const entry = { provider: "antigravity", stale: "signed_out", updated_at: new Date(now - 3 * 3600_000).toISOString() }
  assert.equal(staleReason(entry, now), "Sign in to Antigravity to update limits.")
  assert.equal(staleCaption(entry, now), "Last updated 3 h ago. Sign in to Antigravity to update limits.")
  assert.deepEqual(staleFix(entry), { id: "sign_in", label: "Sign in", params: { provider: "antigravity" } })
  assert.deepEqual(staleFix({ ...entry, instance: "work" })?.params, { provider: "antigravity", instance: "work" })
  for (const stale of ["login_refresh", "throttled", "unavailable", "from_last_run", undefined]) {
    assert.equal(staleFix({ ...entry, stale }), undefined, String(stale))
  }
  // The other captions are unchanged, and a state an older client doesn't know shows nothing.
  assert.equal(staleReason({ ...entry, stale: "login_refresh" }, now), "Waiting for Antigravity to refresh its sign-in.")
  assert.equal(staleReason({ ...entry, stale: "something_new" }, now), null)
})
