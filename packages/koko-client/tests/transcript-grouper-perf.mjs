// Manual bounded workload: bun packages/koko-client/tests/transcript-grouper-perf.mjs
import assert from "node:assert/strict"
import { performance } from "node:perf_hooks"
import { createTurnGrouper, shouldRevealLiveText } from "../src/transcript.ts"

const AT = "2026-09-03T00:00:00Z"
const USAGE = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }
const ROOT = { kind: "root" }
const readTool = (id) => ({ id, name: "Read", input: {}, parent_id: null })

function settledTurn(index) {
  const turnId = `turn-${index}`
  const seq = index * 100
  return [
    { kind: "user", id: `u${index}`, turnId, at: AT, seq: seq + 1, message: { parts: [{ type: "text", text: `request ${index}` }] } },
    { kind: "assistant", id: `a${index}#0`, messageId: `a${index}`, turnId, at: AT, seq: seq + 2, origin: ROOT, segment: 0, text: "Let me look.", thinking: "", complete: true },
    { kind: "tool", id: `tool:${index}`, turnId, at: AT, seq: seq + 3, origin: ROOT, call: readTool(`read-${index}`), stream: "out", output: "done", isError: false, complete: true },
    { kind: "assistant", id: `a${index}#1`, messageId: `a${index}`, turnId, at: AT, seq: seq + 4, origin: ROOT, segment: 1, text: "Finished.", thinking: "", complete: true },
    { kind: "turn_end", id: `end:${index}`, turnId, at: AT, seq: seq + 5, stopReason: "completed", usage: USAGE, costUsd: null, durationMs: 5, terminalMessageId: `a${index}`, error: null },
  ]
}

const history = (turns) => Array.from({ length: turns }, (_, i) => settledTurn(i)).flat()

function report(scenario, times) {
  times.sort((a, b) => a - b)
  console.log(JSON.stringify({
    scenario,
    updates: times.length,
    median_ms: times[Math.floor(times.length / 2)],
    p95_ms: times[Math.ceil(times.length * 0.95) - 1],
  }))
}

// Scenario 1: large settled history, running turn tail assistant replaced per delta.
for (const turns of [100, 400, 3000]) {
  const seeded = history(turns)
  const prompt = { kind: "user", id: "live-user", turnId: "live", at: AT, seq: 1e6, message: { parts: [{ type: "text", text: "stream" }] } }
  const tail = { kind: "assistant", id: "live#0", messageId: "live", turnId: "live", at: AT, seq: 1e6 + 1, origin: ROOT, segment: 0, text: "", thinking: "", complete: false }
  let blocks = [...seeded, prompt, tail]
  const grouper = createTurnGrouper()
  grouper(blocks)
  const times = []
  for (let i = 0; i < 600; i++) {
    const next = { ...tail, text: `chunk ${i}` }
    blocks = [...seeded, prompt, next]
    const start = performance.now()
    const groups = grouper(blocks)
    times.push(performance.now() - start)
    assert.equal(groups.at(-1).work.at(-1), next, "tail delta lands in the running turn")
    assert.equal(groups.length, turns + 1)
  }
  report(`tail-replace/turns=${turns}`, times)
}

// Scenario 2: appending new blocks to a running turn (length changes each update).
for (const turns of [100, 400, 3000]) {
  const seeded = history(turns)
  const prompt = { kind: "user", id: "live-user", turnId: "live", at: AT, seq: 1e6, message: { parts: [{ type: "text", text: "stream" }] } }
  let blocks = [...seeded, prompt]
  const grouper = createTurnGrouper()
  grouper(blocks)
  const times = []
  for (let i = 0; i < 150; i++) {
    const block = i % 2 === 0
      ? { kind: "assistant", id: `live#${i}`, messageId: `live-${i}`, turnId: "live", at: AT, seq: 1e6 + i + 1, origin: ROOT, segment: i, text: `chunk ${i}`, thinking: "", complete: false }
      : { kind: "tool", id: `tool:live:${i}`, turnId: "live", at: AT, seq: 1e6 + i + 1, origin: ROOT, call: readTool(`read-live-${i}`), stream: "", output: null, isError: false, complete: false }
    blocks = [...blocks, block]
    const start = performance.now()
    const groups = grouper(blocks)
    times.push(performance.now() - start)
    assert.equal(groups.length, turns + 1)
  }
  report(`tail-append/turns=${turns}`, times)
}

// Long unbroken payloads (for example, a base64 data URL) and ordinary prose.
for (const [name, text] of [["token", "x".repeat(50000)], ["prose", "hello ".repeat(8300)]]) {
  const times = []
  for (let end = 100; end <= text.length; end += 100) {
    const prefix = text.slice(0, end)
    const start = performance.now()
    const shown = shouldRevealLiveText(prefix, false)
    times.push(performance.now() - start)
    assert.equal(shown, true)
  }
  report(`reveal/${name}`, times)
}
