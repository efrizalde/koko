import assert from "node:assert/strict"
import test from "node:test"

const { draftAnswerValues, draftRestoreLines, draftWorthSaving, expiredRestoreLines, mergeKeptQuestionDrafts, mergeRestoreText, parseQuestionDrafts, pruneQuestionDrafts, sameQuestionDraftAnswers } = await import("../src/questionDrafts.ts")

const answer = (patch = {}) => ({ id: "q1", title: "Which layout?", selected: [], custom: "", touched: false, ...patch })
const draft = (answers, patch = {}) => ({ key: "a1", threadId: "t1", answers, updatedAt: 1, ...patch })

test("only touched answers with content are worth saving", () => {
  assert.equal(draftWorthSaving(draft([answer()])), false)
  assert.equal(draftWorthSaving(draft([answer({ selected: ["Grid"] })])), false, "a pre-picked default is not an answer")
  assert.equal(draftWorthSaving(draft([answer({ touched: true })])), false)
  assert.equal(draftWorthSaving(draft([answer({ selected: ["Grid"], touched: true })])), true)
  assert.equal(draftWorthSaving(draft([answer({ custom: "  rows please ", touched: true })])), true)
})

test("restore lines name the question and carry the user's words", () => {
  const lines = draftRestoreLines(draft([
    answer({ selected: ["Grid"], touched: true }),
    answer({ id: "q2", title: "Anything else?", custom: "keep the header", touched: true }),
    answer({ id: "q3", title: "Untouched?", selected: ["Yes"] }),
    answer({ id: "q4", title: "Blank?", touched: true }),
  ]))
  assert.deepEqual(lines, [
    "For “Which layout?”: Grid",
    "For “Anything else?”: keep the header",
  ])
})

test("multi picks and typed text join into one line", () => {
  assert.deepEqual(draftAnswerValues(answer({ selected: ["A", "B"], custom: " C " })), ["A", "B", "C"])
  assert.deepEqual(draftRestoreLines(draft([answer({ selected: ["A", "B"], custom: "C", touched: true })])), ["For “Which layout?”: A, B, C"])
})

test("expired drafts restore in expiry order", () => {
  const drafts = {
    a2: draft([answer({ title: "Second?", custom: "two", touched: true })], { key: "a2" }),
    a1: draft([answer({ custom: "one", touched: true })]),
  }
  assert.deepEqual(expiredRestoreLines(drafts, ["a1", "missing", "a2"]), [
    "For “Which layout?”: one",
    "For “Second?”: two",
  ])
})

test("merging never clobbers or duplicates composer text", () => {
  const line = "For “Which layout?”: Grid"
  assert.equal(mergeRestoreText("", [line]), line)
  assert.equal(mergeRestoreText("my draft", [line]), `my draft\n\n${line}`)
  assert.equal(mergeRestoreText(`my draft\n\n${line}`, [line]), `my draft\n\n${line}`, "already restored text is not duplicated")
  assert.equal(mergeRestoreText("", [line, line]), line, "a line restored twice lands once")
  assert.equal(mergeRestoreText("my draft", [line, line]), `my draft\n\n${line}`)
  assert.equal(mergeRestoreText("  spaced  \n", [line]), `  spaced\n\n${line}`)
  assert.equal(mergeRestoreText("keep", []), "keep")
})

test("saved drafts parse defensively", () => {
  const parsed = parseQuestionDrafts({
    good: draft([answer({ custom: "hi", touched: true })]),
    junk: "nope",
    empty: draft([answer()]),
    partial: { threadId: "t2", answers: [{ id: "q", title: "T?", selected: ["x", 3], custom: 7, touched: true }, null], updatedAt: "soon" },
  })
  assert.deepEqual(Object.keys(parsed).sort(), ["good", "partial"])
  assert.deepEqual(parsed.partial.answers, [{ id: "q", title: "T?", selected: ["x"], custom: "", touched: true }])
  assert.equal(parsed.partial.updatedAt, 0)
  assert.deepEqual(parseQuestionDrafts(null), {})
  assert.deepEqual(parseQuestionDrafts([1, 2]), {})
})

test("pruning keeps the newest drafts", () => {
  const drafts = Object.fromEntries([1, 2, 3].map((n) => [`a${n}`, draft([], { key: `a${n}`, updatedAt: n })]))
  assert.deepEqual(Object.keys(pruneQuestionDrafts(drafts, 2)).sort(), ["a2", "a3"])
  assert.equal(pruneQuestionDrafts(drafts, 5), drafts)
})

test("a completing send clears only the exact answers that were sent", () => {
  const sent = [answer({ selected: ["Grid"], touched: true })]
  assert.equal(sameQuestionDraftAnswers(sent, [answer({ selected: ["Grid"], touched: true })]), true)
  assert.equal(sameQuestionDraftAnswers([answer({ custom: "typed while sending", touched: true })], sent), false)
  assert.equal(sameQuestionDraftAnswers(sent, undefined), false, "a draft that appeared during the send is newer")
  assert.equal(sameQuestionDraftAnswers(undefined, undefined), true)
})

test("saved drafts landing late never overwrite newer typing or a clear", () => {
  const kept = {
    a1: draft([answer({ custom: "saved words", touched: true })]),
    a2: draft([answer({ custom: "deleted words", touched: true })], { key: "a2" }),
    a3: draft([answer({ custom: "untouched words", touched: true })], { key: "a3" }),
  }
  const current = { a1: draft([answer({ custom: "typed while loading", touched: true })], { updatedAt: 2 }) }
  const merged = mergeKeptQuestionDrafts(kept, current, new Set(["a2"]))
  assert.equal(merged.a1.answers[0].custom, "typed while loading", "newer typing wins over its saved copy")
  assert.equal(merged.a2, undefined, "a draft cleared while loading stays cleared")
  assert.equal(merged.a3.answers[0].custom, "untouched words", "other saved drafts still restore")
})
