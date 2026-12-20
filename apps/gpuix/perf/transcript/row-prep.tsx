// Focused headless benchmark for Transcript row preparation and date work.
// Run from apps/gpuix: bun perf/transcript/row-prep.tsx [turns]
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { emptyThreadState, type Block } from '../../../../packages/koko-client/src/transcript.ts'
import { getState, set } from '../../src/state.ts'
import { Transcript } from '../../src/Transcript.tsx'
import { ThemeProvider } from '../../src/ui.tsx'
import { setLoadedTurnDiffForTest } from '../../src/transcript/store.ts'
import type { Diff } from '../../../../packages/koko-client/src/types.ts'

const count = Number(process.argv[2] ?? 3000)
const threadId = 'row-prep'
const at0 = Date.parse('2026-10-01T08:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
const thread = { id: threadId, title: 'Row prep', status: 'idle', provider: { kind: 'claude-code', instance: 'default' }, created_at: iso(at0), updated_at: iso(at0) } as never
const blocks: Block[] = []
for (let i = 0; i < count; i++) {
  const turnId = `turn-${i}`
  const id = `answer-${i}`
  // Most turns sit close together, with a few multi-hour same-day gaps and day changes.
  const ms = at0 + i * 60_000 + Math.floor(i / 277) * 5 * 3_600_000
  const at = iso(ms)
  blocks.push(
    { kind: 'user', id: `user-${i}`, turnId, at, seq: i * 3 + 1, message: { parts: [{ type: 'text', text: `Prompt ${i}` }] } },
    { kind: 'assistant', id, messageId: id, segment: 0, turnId, at, seq: i * 3 + 2, origin: { kind: 'root' }, complete: true, thinking: '', text: `Answer ${i} with some plain prose.` },
    { kind: 'turn_end', id: `end-${i}`, turnId, at, seq: i * 3 + 3, stopReason: 'completed', durationMs: 1000, error: null, terminalMessageId: id, costUsd: null, usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 } },
  )
}
const smallDiff = (turn: number): Diff => ({ from: 'a', to: 'b', patch: '', files: [{ path: `src/file-${turn}.ts`, status: 'modified', additions: 1, deletions: 0, binary: false }] }) as never
for (let i = 0; i < count; i += 50) setLoadedTurnDiffForTest(threadId, `turn-${i}`, smallDiff(i))

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
// The reconciler path is resolved from the package entry at runtime, so static import cannot name it.
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const hosts = new Map<number, { type: string }>()
const renderer = {
  applyBatch(json: string) {
    for (const [op, id, value] of JSON.parse(json) as [string, number, unknown][]) {
      if (op === 'createElement') hosts.set(id, { type: String(value) })
      else if (op === 'destroyElement') hosts.delete(id)
    }
    return []
  },
  setWindowKeyEvents() {},
  setWindowSelectionChange() {},
  addLayoutObserver() { return 1 },
  removeLayoutObserver() {},
  isLayoutObserverActive() { return true },
  getListScrollTop() { return [0, 0] },
}
const root = createRoot(renderer)
const open = { ...emptyThreadState(), thread, loaded: true, blocks }
set({ status: 'open', selectedId: threadId, open })
const mountStart = performance.now()
flushSync(() => root.render(<ThemeProvider><Transcript /></ThemeProvider>))
const mountMs = performance.now() - mountStart

const measure = (label: string, iterations: number, action: (i: number) => void) => {
  for (let i = 0; i < 5; i++) flushSync(() => action(i))
  const times: number[] = []
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now()
    flushSync(() => action(i))
    times.push(performance.now() - t0)
  }
  times.sort((a, b) => a - b)
  const median = times[Math.floor(times.length / 2)]!
  const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))]!
  console.log(JSON.stringify({ label, count, medianMs: +median.toFixed(3), p95Ms: +p95.toFixed(3) }))
}

// A diff-version bump forces Transcript's rows memo over every turn while no row changes.
measure('rows-recompute', 45, () => setLoadedTurnDiffForTest(threadId, '__bump__', null))
// Loading and clearing a real diff rebuilds that turn's rows on every other update.
measure('diff-toggle', 30, i => setLoadedTurnDiffForTest(threadId, `turn-${count - 2}`, i % 2 === 0 ? smallDiff(count - 2) : null))

console.log(JSON.stringify({ label: 'mount', count, mountMs: +mountMs.toFixed(1), hosts: hosts.size, state: getState().status }))
root.unmount()
