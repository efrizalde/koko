import test from "node:test"
import assert from "node:assert/strict"
import { applyEvent, emptyThreadState, foldCompactionNotices } from "../src/transcript.ts"
import { compactionDuration, compactionSaving, compactionSizes, harnessCompaction, harnessCompactionDetail } from "../src/compaction.ts"

const T = "turn-1"
const START = "2026-12-20T10:00:00Z"

function fold(payloads, state = emptyThreadState()) {
  payloads.forEach(([at, payload], i) => {
    state = applyEvent(state, { seq: state.lastSeq + i + 1, turn_id: T, at, ...payload })
  })
  return state
}

const notice = (text, data = null) => ({ kind: "provider_notice", level: "info", text, data })
const notices = (state) => state.blocks.filter((b) => b.kind === "notice")

test("every harness's compaction words are read", () => {
  assert.deepEqual(harnessCompaction("compacting context", null), { state: "running", before: null, after: null, trigger: null, startedAt: null })
  assert.equal(harnessCompaction("Compacting context…", null).state, "running")
  assert.equal(harnessCompaction("Automatically compacting context", null).trigger, "auto")
  assert.equal(harnessCompaction("context compacted", null).state, "done")
  assert.equal(harnessCompaction("Cursor compacted the conversation", null).state, "done")
  assert.deepEqual(harnessCompaction("Context compacted to 38000 tokens", { trigger: "manual", pre_tokens: 312_000, post_tokens: 38_000 }), {
    state: "done", before: 312_000, after: 38_000, trigger: "manual", startedAt: null,
  })
  // The size in the words stands in when the data has none.
  assert.equal(harnessCompaction("Context compacted to 41000 tokens", null).after, 41_000)
  // Koko's own notices carry a kind and are not the harness's.
  assert.equal(harnessCompaction("Compacted in the background: 180K → 42K tokens", { kind: "background_compaction" }), null)
  assert.equal(harnessCompaction("Edit denied: no", null), null)
})

test("a compaction's start and finish are one row that settles in place", () => {
  const running = fold([
    [START, { kind: "turn_started", message_id: "m1", message: { parts: [{ type: "text", text: "go" }] } }],
    [START, notice("compacting context")],
  ])
  assert.equal(notices(running).length, 1)
  const [open] = notices(running)
  assert.equal(harnessCompaction(open.text, open.data).state, "running")

  const done = fold([["2026-12-20T10:00:24Z", notice("Context compacted to 38000 tokens", { trigger: "auto", pre_tokens: 312_000, post_tokens: 38_000 })]], running)
  assert.equal(notices(done).length, 1)
  const [row] = notices(done)
  assert.equal(row.id, open.id, "the row keeps its identity")
  const read = harnessCompaction(row.text, row.data)
  assert.deepEqual(read, { state: "done", before: 312_000, after: 38_000, trigger: "auto", startedAt: START })
  assert.equal(harnessCompactionDetail(read, row.at), "Auto-compacted · 312K → 38K tokens · took 24s")
})

test("a repeated start is dropped and the start's trigger carries over", () => {
  const state = fold([
    [START, { kind: "turn_started", message_id: "m1", message: { parts: [{ type: "text", text: "go" }] } }],
    [START, notice("Automatically compacting context")],
    [START, notice("Automatically compacting context")],
    ["2026-12-20T10:01:04Z", notice("Context compacted")],
  ])
  assert.equal(notices(state).length, 1)
  const [row] = notices(state)
  const read = harnessCompaction(row.text, row.data)
  assert.equal(read.trigger, "auto")
  assert.equal(compactionDuration(read.startedAt, row.at), "1m 04s")
})

test("a finish with no start is its own row, and a later compaction is a new row", () => {
  const state = fold([
    [START, { kind: "turn_started", message_id: "m1", message: { parts: [{ type: "text", text: "go" }] } }],
    [START, notice("Context compacted")],
    [START, notice("compacting context")],
    [START, notice("Context compacted to 50000 tokens")],
  ])
  assert.equal(notices(state).length, 2)
})

test("a transcript read in one piece folds the same way", () => {
  const blocks = [
    { kind: "notice", id: "notice:2", turnId: T, at: START, seq: 2, level: "info", text: "Compacting context…" },
    { kind: "notice", id: "notice:3", turnId: T, at: "2026-12-20T10:00:09Z", seq: 3, level: "info", text: "Context compacted" },
  ]
  const folded = foldCompactionNotices(blocks)
  assert.equal(folded.length, 1)
  assert.equal(folded[0].id, "notice:2")
  assert.equal(folded[0].text, "Context compacted")
  assert.equal(folded[0].data.compaction_started_at, START)
})

test("sizes and savings", () => {
  assert.equal(compactionSaving(312_000, 38_000), 88)
  assert.equal(compactionSaving(null, 38_000), null)
  assert.equal(compactionSaving(30_000, 38_000), null)
  assert.equal(compactionSizes(312_000, 38_000), "312K → 38K")
  assert.equal(compactionSizes(null, 38_000), "now 38K")
  assert.equal(compactionSizes(312_000, null), "from 312K")
  assert.equal(compactionSizes(null, null), null)
})

import { autoCompactMark } from "../src/compaction.ts"

test("the auto-compact mark needs a known threshold below the window", () => {
  assert.deepEqual(autoCompactMark(200_000, 1_000_000), { tokens: 200_000, fraction: 0.2, label: "Auto-compacts at 200K tokens" })
  assert.equal(autoCompactMark(null, 1_000_000), null)
  assert.equal(autoCompactMark(1_000_000, 1_000_000), null)
  assert.equal(autoCompactMark(2_000_000, 1_000_000), null)
})

test("after a compaction the meter reads unknown until the next report, and clearing resets it", () => {
  const usage = { kind: "provider_usage_updated", usage: { context: { used_tokens: 312_000, window_tokens: 1_000_000 }, limits: [{ name: "5 hours", used_percent: 38, window_minutes: 300, resets_at: null }] } }
  let state = fold([[START, { kind: "turn_started", message_id: "m1", message: { parts: [{ type: "text", text: "go" }] } }], [START, usage], [START, notice("Context compacted")]])
  assert.equal(state.contextMeter, "unknown")
  assert.equal(state.providerUsage.context, undefined)
  assert.equal(state.providerUsage.limits.length, 1, "plan limits stay")
  state = fold([[START, { kind: "provider_usage_updated", usage: { context: { used_tokens: 38_000, window_tokens: 1_000_000 } } }]], state)
  assert.equal(state.contextMeter, undefined)
  assert.equal(state.providerUsage.context.used_tokens, 38_000)
  // A reported post-compaction size is the fresh figure, not unknown.
  state = fold([[START, notice("Context compacted to 41000 tokens")]], state)
  assert.equal(state.contextMeter, undefined)
  assert.equal(state.providerUsage.context.used_tokens, 41_000)
  state = fold([[START, { kind: "session_cleared" }]], state)
  assert.equal(state.contextMeter, "cleared")
  assert.equal(state.providerUsage.context, undefined)
})

test("a background compaction switch also drops the stale figure", () => {
  const usage = { kind: "provider_usage_updated", usage: { context: { used_tokens: 180_000, window_tokens: 200_000 } } }
  const state = fold([[START, usage], [START, { kind: "background_compaction_switched", context_tokens_before: 180_000, context_tokens_after: null, tail_turns: 2 }]])
  assert.equal(state.contextMeter, "unknown")
  assert.equal(state.providerUsage?.context, undefined)
})
