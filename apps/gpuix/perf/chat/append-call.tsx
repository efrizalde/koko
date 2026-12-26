// What one arriving tool call costs an open run: rows re-rendered and React commit time, with a stubbed native
// renderer (no layout, paint or GPU). Synthetic data only. Run from apps/gpuix:
//   bun perf/chat/append-call.tsx
//   bun perf/chat/append-call.tsx --root C:/path/to/baseline/apps/gpuix
// Runs stay under WorkWindow's paging threshold (32), so every member is mounted.
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

process.env.NODE_ENV = 'production'
process.env.KOKO_REDUCED_MOTION = '1'

const at = process.argv.indexOf('--root')
const ROOT = path.resolve(at >= 0 ? process.argv[at + 1]! : path.resolve(import.meta.dir, '../..'))
const require = createRequire(path.join(ROOT, 'package.json'))
const load = (file: string) => import(pathToFileURL(file).href)
const { createElement } = await load(require.resolve('react'))
const { createRoot, flushSync } = await load(path.join(path.dirname(require.resolve('@gpuix/react')), 'reconciler/reconciler.js'))
const { PaneProvider } = await load(path.join(ROOT, 'src/state.ts'))
const { WorkRunRow } = await load(path.join(ROOT, 'src/transcript/WorkRun.tsx'))
const { setRowStateDefault } = await load(path.join(ROOT, 'src/transcript/store.ts'))

const SIZE = 30, ROUNDS = 400, WARMUP = 50
let reads = 0
const blocks = Array.from({ length: SIZE + 1 }, (_, i) => ({
  kind: 'tool', id: `call-${i}`, turnId: 'turn', seq: i + 1, origin: { kind: 'root' },
  // Each member render reads `at` once (`useFresh`).
  get at() { reads++; return '2026-10-01T00:00:00Z' },
  call: { id: `call-${i}`, name: 'Bash', input: { command: `echo ${i}` } },
  stream: '', output: 'ok', isError: false, complete: true,
}))
const ctx = { threadId: 'thread', tasksByToolCall: new Map(), childrenByParent: new Map(), children: [] }
setRowStateDefault((key: string) => (key.endsWith(':group:call-0') ? true : undefined))
const root = createRoot({ applyBatch: () => [], setWindowKeyEvents() {}, setWindowSelectionChange() {} })
const before = blocks.slice(0, SIZE)
const render = (list: typeof blocks) => flushSync(() => root.render(
  createElement(PaneProvider, { id: 'append-bench' }, createElement(WorkRunRow, { blocks: list, ctx }))))

const times: number[] = []
let rendered = 0
for (let round = 0; round < WARMUP + ROUNDS; round++) {
  render(before)
  reads = 0
  const start = performance.now()
  render(blocks)
  const elapsed = performance.now() - start
  if (round < WARMUP) continue
  times.push(elapsed)
  // The run's header reads the first block's `at` too.
  rendered = reads - 1
}
root.unmount()
times.sort((a, b) => a - b)
const q = (p: number) => Number(times[Math.floor((times.length - 1) * p)]!.toFixed(3))
console.log(JSON.stringify({ root: ROOT, members: SIZE, rounds: ROUNDS, rowsRenderedPerAppend: rendered, medianMs: q(0.5), p95Ms: q(0.95) }))
