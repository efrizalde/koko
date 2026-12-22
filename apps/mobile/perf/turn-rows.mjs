// Run with node --experimental-strip-types apps/mobile/perf/turn-rows.mjs
// Measure projection only. The React Native list and device rendering are excluded.
import assert from "node:assert/strict";
import { createTurnRows } from "../src/state/turnRows.ts";

for (const turns of [400, 3000]) {
  const history = [];
  for (let i = 0; i < turns; i++) {
    const base = { turnId: "t" + i, at: "2026-12-19T00:00:00Z", origin: { kind: "root" } };
    history.push(
      { ...base, kind: "user", id: "u" + i, seq: history.length + 1, message: { parts: [{ type: "text", text: "Inspect" }] } },
      { ...base, kind: "tool", id: "tool" + i, seq: history.length + 2, call: { id: "call" + i, name: "read_file", input: {} }, stream: "", output: "ok", complete: true, isError: false },
      { ...base, kind: "turn_end", id: "end" + i, seq: history.length + 3, stopReason: "completed", durationMs: 1500, usage: {} },
    );
  }
  const tail = { ...history[0], id: "prompt", turnId: "live", seq: history.length + 1 };
  history.push(tail);
  const reply = { ...tail, kind: "assistant", id: "a", messageId: "a", segment: 0, seq: tail.seq + 1, complete: false, thinking: "" };
  for (const count of [0, 20]) {
    const project = createTurnRows("thread");
    const expanded = new Set(Array.from({ length: count }, (_, i) => "t" + i));
    const times = [];
    let first;
    for (let i = 0; i < 220; i++) {
      const blocks = [...history, { ...reply, text: "Streaming text " + i }];
      const start = performance.now();
      const rows = project(blocks, expanded);
      if (i >= 20) times.push(performance.now() - start);
      first ??= rows[0];
      assert.equal(rows[0], first);
      assert.equal(rows.filter(row => row.kind === "work" && row.expanded).length, count);
    }
    times.sort((a, b) => a - b);
    console.log({ turns, count, medianMs: times[100], p95Ms: times[189] });
  }
}
