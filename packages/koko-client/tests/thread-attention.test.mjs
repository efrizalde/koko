// Attention triage: the cycle order, wrap-around, and what marking a thread
// unread restores. Dismissed threads stay out of the cycle until new events.
import assert from "node:assert/strict"
import test from "node:test"

const { attentionItems, attentionKind, markUnreadSignals, nextAttentionThread } = await import("../src/threadAttention.ts")

const thread = (id, status, updated_at, last_seq = 10) => ({ id, status, updated_at, last_seq, parent_thread_id: null, subagent: false })

const blocked = thread("blocked", "awaiting-approval", "2026-12-08T10:00:00Z")
const failed = thread("failed", "failed", "2026-12-08T11:00:00Z")
const doneNew = thread("done-new", "idle", "2026-12-08T12:00:00Z")
const doneOld = thread("done-old", "idle", "2026-12-08T09:00:00Z")
const quiet = thread("quiet", "idle", "2026-12-08T13:00:00Z")
const archived = thread("archived", "archived", "2026-12-08T14:00:00Z")
// Judged the same afternoon, inside the failed claim's four-hour bound (expiry itself is covered in src tests).
const signals = { unread: { "done-new": true, "done-old": true, archived: true }, now: Date.parse("2026-12-08T14:30:00Z") }

test("the cycle runs blocked, then failed, then finished-unseen newest first", () => {
  const items = attentionItems([doneOld, quiet, failed, archived, doneNew, blocked], signals)
  assert.deepEqual(items.map((i) => i.thread.id), ["blocked", "failed", "done-new", "done-old"])
})

test("next attention wraps around and visits each thread once per cycle", () => {
  const items = attentionItems([blocked, failed, doneNew, doneOld], signals)
  const visited = []
  let current = null
  for (let i = 0; i < 5; i++) {
    current = nextAttentionThread(items, current).id
    visited.push(current)
  }
  assert.deepEqual(visited, ["blocked", "failed", "done-new", "done-old", "blocked"])
})

test("a current thread outside the list starts at the head; an empty list goes nowhere", () => {
  const items = attentionItems([failed, doneNew], signals)
  assert.equal(nextAttentionThread(items, "quiet")?.id, "failed")
  assert.equal(nextAttentionThread(items, null)?.id, "failed")
  assert.equal(nextAttentionThread([], "failed"), null)
  assert.equal(nextAttentionThread(items.slice(0, 1), "failed")?.id, "failed")
})

test("a dismissed thread stays out of the cycle until newer events arrive", () => {
  const dismissed = { ...signals, attentionDismissals: { failed: 10, blocked: 10 } }
  assert.deepEqual(attentionItems([blocked, failed, doneNew], dismissed).map((i) => i.thread.id), ["done-new"])
  const newer = { ...failed, last_seq: 11 }
  assert.deepEqual(attentionItems([blocked, newer, doneNew], dismissed).map((i) => i.thread.id), ["failed", "done-new"])
})

test("marking unread restores the badge a dismissal waved off", () => {
  const dismissed = { unread: {}, attentionDismissals: { failed: 10 }, now: signals.now }
  assert.equal(attentionKind(failed, dismissed), null)
  const marked = markUnreadSignals(dismissed, "failed")
  assert.deepEqual(marked.unread, { failed: true })
  assert.deepEqual(marked.attentionDismissals, {})
  assert.equal(attentionKind(failed, { ...marked, now: signals.now }), "failed")
})

test("marking a finished thread unread makes it done-unseen again", () => {
  assert.equal(attentionKind(quiet, signals), null)
  const marked = markUnreadSignals(signals, "quiet")
  assert.equal(attentionKind(quiet, marked), "done")
  assert.equal(marked.unread["done-new"], true)
})
