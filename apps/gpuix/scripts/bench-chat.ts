// Chat performance benchmark for the desktop GPUIX transcript.
// Runs the production React components through the installed GPUIX reconciler with a stubbed native
// renderer: no window, no GPU, no daemon, no real user data. Synthetic threads are seeded straight
// into app state, as in perf/transcript/fixture.tsx.
//
// Run from apps/gpuix:
//   bun scripts/bench-chat.ts
//   bun scripts/bench-chat.ts --root C:/path/to/baseline/apps/gpuix   # compare a baseline snapshot
//   bun scripts/bench-chat.ts --samples 9 --json perf/chat-bench.json
//
// What is measured: JavaScript render + commit + GPUIX mutation-queue work through flushSync, retained
// host nodes in the stub tree, and mutation counts. What is NOT measured: native GPUI layout/paint,
// font shaping, GPU, input delivery or daemon latency. NODE_ENV=production (the default here) makes
// React use its production reconciler. KOKO_REDUCED_MOTION=1 keeps disclosures synchronous.
//
// Dynamic imports are deliberate: env vars (scratch data/config dirs) must be set before app modules
// evaluate, and --root selects a baseline snapshot at runtime. Type-only imports are hoisted and safe.
import type { ComponentType, ReactNode } from 'react'
import type { Block, ThreadState } from '../../../packages/koko-client/src/transcript.ts'
import type { RowContext } from '../src/transcript/rows.tsx'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const argv = process.argv.slice(2)
const argValue = (name: string): string | undefined => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const ROOT = path.resolve(argValue('--root') ?? path.resolve(import.meta.dir, '..'))
const SAMPLES = Math.max(1, Number(argValue('--samples') ?? '7'))
const WARMUP = Math.max(0, Number(argValue('--warmup') ?? '2'))
const JSON_OUT = argValue('--json')
const SCRATCH = mkdtempSync(path.join(tmpdir(), 'koko-chat-bench-'))

process.env.NODE_ENV = 'production'
process.env.KOKO_DATA_DIR = path.join(SCRATCH, 'data')
process.env.KOKO_CLIENT_CONFIG_DIR = path.join(SCRATCH, 'config')
process.env.KOKO_URL = ''
process.env.KOKO_TOKEN = ''
process.env.KOKO_APPEARANCE = 'dark'
process.env.KOKO_REDUCED_MOTION = '1'
process.env.KOKO_GPUIX_ENVIRONMENT = 'local'
mkdirSync(process.env.KOKO_DATA_DIR, { recursive: true })
mkdirSync(process.env.KOKO_CLIENT_CONFIG_DIR, { recursive: true })

const require = createRequire(path.join(ROOT, 'package.json'))
// Load React after NODE_ENV=production so its build matches react-reconciler's, which @gpuix/react imports.
const { createElement, useState } = await import('react') as typeof import('react')
const gpuixDir = path.dirname(require.resolve('@gpuix/react'))
const { createRoot, flushSync } = await import(pathToFileURL(path.join(gpuixDir, 'reconciler/reconciler.js')).href) as {
  createRoot: (renderer: unknown) => { render: (node: unknown) => void; unmount: () => void }
  flushSync: (fn: () => void) => void
}
const { handleGpuixEvent } = await import(pathToFileURL(path.join(gpuixDir, 'reconciler/event-registry.js')).href) as {
  handleGpuixEvent: (payload: Record<string, unknown>, renderer: unknown) => boolean
}

const mod = async <T>(rel: string): Promise<T> => import(pathToFileURL(path.join(ROOT, rel)).href) as Promise<T>
const { ThemeProvider } = await mod<{ ThemeProvider: ComponentType<{ children: ReactNode }> }>('src/ui.tsx')
const { Transcript } = await mod<{ Transcript: ComponentType<{ onOpenMain?: () => void }> }>('src/Transcript.tsx')
const { WorkRows, GROUP_TREE } = await mod<{
  WorkRows: ComponentType<{ blocks: readonly Block[]; ctx: RowContext; compact?: boolean }>
  GROUP_TREE: { x: number; tickEnd: number }
}>('src/transcript/rows.tsx')
const { TreeGroup } = await mod<{ TreeGroup: ComponentType<{ x: number; tickEnd: number; inset?: number; gap?: number; open?: boolean; children?: ReactNode }> }>('src/tree/Tree.tsx')
const stateMod = await mod<{
  set: (patch: Record<string, unknown>) => void
  getState: () => { open: ThreadState }
}>('src/state.ts')
const storeMod = await mod<{
  setRowStateDefault: (value: ((key: string) => unknown) | null) => void
  resetRowState: () => void
}>('src/transcript/store.ts')
const clientTranscript = await mod<{
  emptyThreadState: () => ThreadState
  buildWorkHierarchy: (blocks: readonly Block[]) => { childrenByParent: Map<string, Extract<Block, { kind: 'tool' }>[]> }
}>('../../packages/koko-client/src/transcript.ts')
const { set, getState } = stateMod
const { setRowStateDefault, resetRowState } = storeMod


// ---- synthetic fixtures (no user data) ----

const AT = '2026-10-01T00:00:00Z'
const THREAD = {
  id: 'bench-thread', title: 'Synthetic chat benchmark', status: 'idle',
  provider: { kind: 'claude-code', instance: 'default' },
  created_at: AT, updated_at: AT, cwd: '/workspace/koko', project_id: 'bench-project',
}

function toolBlock(turnId: string, index: number, kind: 'command' | 'edit'): Block {
  const id = `tool-${turnId}-${index}`
  if (kind === 'edit') {
    return {
      kind: 'tool', id, turnId, at: AT, seq: 10 + index, origin: { kind: 'root' },
      call: {
        id,
        name: 'Edit',
        input: {
          file_path: `/workspace/src/file-${index}.ts`,
          old_string: `export const value = ${index}\nexport const oldLine = "before"\n`,
          new_string: `export const value = ${index}\nexport const oldLine = "after"\n`,
        },
      },
      stream: '', output: { isError: false }, isError: false, complete: true,
    } as Block
  }
  return {
    kind: 'tool', id, turnId, at: AT, seq: 10 + index, origin: { kind: 'root' },
    call: { id, name: 'Bash', input: { command: `bun test src/part-${index}.test.ts` } },
    stream: '', output: `ok ${index}\n`, isError: false, complete: true,
  } as Block
}

function narration(turnId: string, index: number): Block {
  const id = `narr-${turnId}-${index}`
  return {
    kind: 'assistant', id, messageId: id, segment: 0, turnId, at: AT, seq: 9 + index,
    origin: { kind: 'root' }, complete: true, thinkingComplete: true, thinking: '',
    text: `Step ${index} finished; the next group follows.`,
  } as Block
}

function userBlock(turnId: string, prompt = 'Run the work history benchmark.'): Block {
  return {
    kind: 'user', id: `user-${turnId}`, turnId, at: AT, seq: 1,
    message: { parts: [{ type: 'text', text: prompt }] },
  } as Block
}

function answerBlock(turnId: string, text = 'Done. All checks passed.\n\nFinal answer paragraph.'): Block {
  const id = `answer-${turnId}`
  return {
    kind: 'assistant', id, messageId: id, segment: 0, turnId, at: AT, seq: 900_000,
    origin: { kind: 'root' }, complete: true, thinkingComplete: true, thinking: '', text,
  } as Block
}

function turnEnd(turnId: string): Block {
  return {
    kind: 'turn_end', id: `end-${turnId}`, turnId, at: AT, seq: 999_999,
    stopReason: 'completed', durationMs: 1200, error: null,
    terminalMessageId: `answer-${turnId}`,
    costUsd: null, usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 },
  } as Block
}

interface WorkSpec { kind: 'command' | 'edit'; count: number; open?: number; groups?: number }

function buildTurn(spec: WorkSpec, turnId = 'bench-turn'): { blocks: Block[]; toolIds: string[]; groupIds: string[] } {
  const blocks: Block[] = [userBlock(turnId)]
  const toolIds: string[] = []
  const groupIds: string[] = []
  const groups = spec.groups ?? 1
  const perGroup = Math.max(1, Math.floor(spec.count / groups))
  let seq = 10
  for (let g = 0; g < groups; g++) {
    if (g > 0) blocks.push({ ...narration(turnId, g), seq: seq++ } as Block)
    for (let i = 0; i < perGroup; i++) {
      const block = { ...toolBlock(turnId, g * perGroup + i, spec.kind), seq: seq++ } as Block
      if (i === 0) groupIds.push(`group:${block.id}`)
      toolIds.push(block.id)
      blocks.push(block)
    }
  }
  blocks.push(answerBlock(turnId), turnEnd(turnId))
  return { blocks, toolIds, groupIds }
}

/** Row-state defaults keyed by `main:<kind>:<id>`: work folds open, selected group/tool disclosures open. */
function rowDefaultFor(openGroups: ReadonlySet<string> | 'all' | 'none', openTools: ReadonlySet<string>) {
  return (key: string): unknown => {
    const [, kindName, id] = key.split(':')
    if (kindName === 'work') return openGroups !== 'none'
    if (kindName === 'group') return openGroups === 'all' ? true : openGroups === 'none' ? false : openGroups.has(id!)
    if (kindName === 'tool') return openTools.has(id!)
    return undefined
  }
}

// ---- stub native renderer (mirrors existing GPUIX test doubles) ----

interface StubNode { id: number; type: string; props: Record<string, unknown>; children: Set<number>; parent?: number }

function createStubRenderer(initialAnchor: [number, number] = [0, 0]) {
  const nodes = new Map<number, StubNode>()
  const observers = new Map<number, { target: unknown; callback: (error: null, event: Record<string, unknown>) => void }>()
  let nextObserver = 0
  let rootId = 0
  let mutations = 0
  let batches = 0
  let anchor: [number, number] = initialAnchor

  const drop = (id: number, destroyed: number[]) => {
    const node = nodes.get(id)
    if (!node) return
    for (const child of [...node.children]) drop(child, destroyed)
    if (node.parent !== undefined) nodes.get(node.parent)?.children.delete(id)
    nodes.delete(id)
    destroyed.push(id)
  }

  const renderer = {
    applyBatch(json: string) {
      batches++
      const ops = JSON.parse(json) as [string, number, unknown, unknown][]
      mutations += ops.length
      const destroyed: number[] = []
      for (const [op, id, a, b] of ops) {
        if (op === 'createElement') nodes.set(id, { id, type: String(a), props: {}, children: new Set() })
        else if (op === 'setCustomProp') { const n = nodes.get(id); if (n) n.props[String(a)] = b }
        else if (op === 'setStyle') { const n = nodes.get(id); if (n) n.props.style = a }
        else if (op === 'setText') { const n = nodes.get(id); if (n) n.props.text = a }
        else if (op === 'appendChild' || op === 'insertBefore') {
          const parent = nodes.get(id), childId = a as number, child = nodes.get(childId)
          if (parent && child) { parent.children.add(childId); child.parent = id }
        } else if (op === 'removeChild') {
          const parent = nodes.get(id), childId = a as number, child = nodes.get(childId)
          if (parent && child) { parent.children.delete(childId); child.parent = undefined }
        } else if (op === 'destroyElement') drop(id, destroyed)
        else if (op === 'setRoot') rootId = id
      }
      return destroyed
    },
    getElementBounds: () => null,
    addLayoutObserver(target: unknown, callback: (error: null, event: Record<string, unknown>) => void) {
      const token = ++nextObserver
      observers.set(token, { target, callback })
      return token
    },
    removeLayoutObserver(token: number) { observers.delete(token) },
    isLayoutObserverActive(token: number) { return observers.has(token) },
    setWindowKeyEvents() {},
    setWindowSelectionChange() {},
    getSelectedText: () => null,
    getListScrollTop: () => anchor,
    getWindowSize: () => ({ width: 1280, height: 820 }),
    getFocusedElementId: () => null,
    focusElement() {},
    scrollToItem() {},
  }

  const find = (testId: string): number | undefined => {
    for (const [id, node] of nodes) if (node.props.testId === testId) return id
    return undefined
  }
  return {
    renderer,
    get mutations() { return mutations },
    get batches() { return batches },
    get hostNodes() { return nodes.size },
    get rootId() { return rootId },
    resetCounters() { mutations = 0; batches = 0 },
    setAnchor(index: number, offset = 0) { anchor = [index, offset] },
    /** Deliver a list scroll/layout observation to the registered observers (Windows anchor path). */
    observeList(anchorValue: [number, number], frame: number) {
      anchor = anchorValue
      for (const { callback } of observers.values()) {
        callback(null, { elementId: 0, rect: null, clippedRect: null, scrollTop: anchorValue, frame })
      }
    },
    find,
    props(testId: string): Record<string, unknown> | undefined {
      const id = find(testId)
      return id === undefined ? undefined : nodes.get(id)?.props
    },
    countTestPrefix(prefix: string): number {
      let n = 0
      for (const node of nodes.values()) if (typeof node.props.testId === 'string' && node.props.testId.startsWith(prefix)) n++
      return n
    },
    fire(testId: string, payload: Record<string, unknown>): void {
      const id = find(testId)
      if (id === undefined) throw new Error(`No element with testId ${testId}`)
      handleGpuixEvent({ elementId: id, ...payload }, renderer)
    },
  }
}

function makeThreadState(blocks: Block[]): ThreadState {
  return { ...clientTranscript.emptyThreadState(), thread: THREAD as never, loaded: true, blocks }
}

function mountTranscript(opts: { blocks: Block[]; anchor?: [number, number] }) {
  const stub = createStubRenderer(opts.anchor)
  resetRowState()
  set({ status: 'open', selectedId: THREAD.id, open: makeThreadState(opts.blocks), threads: [THREAD], projects: [] })
  const root = createRoot(stub.renderer)
  flushSync(() => root.render(createElement(ThemeProvider, null, createElement(Transcript))))
  return { stub, root }
}

const timeSync = (fn: () => void): number => {
  const t0 = performance.now()
  flushSync(fn)
  return performance.now() - t0
}

function quantile(values: number[], q: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))]!
}
const median = (values: number[]) => quantile(values, 0.5)
const p95 = (values: number[]) => quantile(values, 0.95)

async function sample(warmup: number, samples: number, fn: (i: number) => number | Promise<number>): Promise<{ samples: number[]; median: number; p95: number }> {
  const all: number[] = []
  for (let i = 0; i < warmup + samples; i++) all.push(await fn(i))
  const measured = all.slice(warmup)
  return { samples: measured, median: median(measured), p95: p95(measured) }
}

interface Timing { median: number; p95: number; samples: number[] }

interface WorkScenarioResult {
  name: string
  description: string
  expansion: Timing
  recreatedContext: { median: number; p95: number; samples: number[]; sameContextMedian: number }
  oneChangedResult: { median: number; p95: number; samples: number[]; mutations: number; batches: number }
  mountedHostNodes: number
  rendererMutations: number
  rendererBatches: number
  workRunRows: number
  openToolPanels: number
}

const WORK_SCENARIOS: { name: string; description: string; spec: WorkSpec }[] = [
  { name: 'commands-5-open-1', description: '5 commands, 1 terminal open', spec: { kind: 'command', count: 5, open: 1 } },
  { name: 'commands-100', description: '100 commands, closed panels', spec: { kind: 'command', count: 100, open: 0 } },
  { name: 'commands-250-25open', description: '250 commands, 25 terminals open', spec: { kind: 'command', count: 250, open: 25 } },
  { name: 'commands-250-allopen', description: '250 commands, all terminals open', spec: { kind: 'command', count: 250, open: 250 } },
  { name: 'groups-50x5', description: '50 WorkRun groups x 5 commands, 1 terminal open per group', spec: { kind: 'command', count: 250, groups: 50, open: 50 } },
  { name: 'commands-1000', description: '1000 commands, closed panels', spec: { kind: 'command', count: 1000, open: 0 } },
  { name: 'edits-100-10diff', description: '100 edits, 10 diffs open', spec: { kind: 'edit', count: 100, open: 10 } },
]

async function runWorkScenario(scenario: { name: string; description: string; spec: WorkSpec }): Promise<WorkScenarioResult> {
  const { blocks, toolIds, groupIds } = buildTurn(scenario.spec)
  const open = scenario.spec.open ?? 0
  const openToolIds = new Set<string>()
  if (scenario.spec.groups && open) {
    const perGroup = Math.max(1, Math.floor(scenario.spec.count / scenario.spec.groups))
    for (let g = 0; g < scenario.spec.groups; g++) openToolIds.add(toolIds[g * perGroup]!)
  } else {
    for (const id of toolIds.slice(0, open)) openToolIds.add(id)
  }
  const openGroups: ReadonlySet<string> | 'all' | 'none' = new Set(groupIds.map((g) => g.replace(/^group:/, '')))
  setRowStateDefault(rowDefaultFor(openGroups, openToolIds))
  const { stub, root } = mountTranscript({ blocks })

  // Expansion = clicking the Worked for disclosure, which mounts its work tree.
  const expansion = await sample(WARMUP, SAMPLES, () => {
    if (stub.props('worked-bench-turn')?.['aria-expanded'] === true) flushSync(() => { stub.fire('worked-bench-turn', { eventType: 'click', x: 10, y: 10 }) })
    return timeSync(() => { stub.fire('worked-bench-turn', { eventType: 'click', x: 10, y: 10 }) })
  })

  // Leave it open for node/mutation counts and update measurements.
  if (stub.props('worked-bench-turn')?.['aria-expanded'] !== true) flushSync(() => { stub.fire('worked-bench-turn', { eventType: 'click', x: 10, y: 10 }) })
  const mountedHostNodes = stub.hostNodes
  const rendererMutations = stub.mutations
  const rendererBatches = stub.batches
  const workRunRows = stub.countTestPrefix('work-run-')
  const openToolPanels = stub.countTestPrefix('tool-panel-')

  // One changed result: replace one tool block's output and publish through app state.
  let changeIndex = 0
  let lastMutations = 0
  let lastBatches = 0
  const PACE_WAIT = 72
  const updatedIds = openToolIds.size ? [...openToolIds] : toolIds
  const changed = await sample(WARMUP, SAMPLES, async () => {
    // usePacedBlocks coalesces bursts at PACE_MS (66 ms); let the pace window elapse so the next change
    // commits synchronously inside set() + flushSync, exactly as a quiet-spaced tool result does.
    await Bun.sleep(PACE_WAIT)
    const current = getState().open.blocks
    const targetId = updatedIds[changeIndex % updatedIds.length]!
    const idx = current.findIndex((b) => b.id === targetId)
    if (idx < 0) throw new Error(`${scenario.name}: tool block not found`)
    const before = current[idx]!
    if (before.kind !== 'tool') throw new Error(`${scenario.name}: block is not a tool`)
    const nextBlocks = current.slice()
    nextBlocks[idx] = { ...before, output: scenario.spec.kind === 'edit' ? { isError: false, updated: changeIndex } : `ok ${changeIndex} updated\n` }
    changeIndex++
    stub.resetCounters()
    const ms = timeSync(() => {
      set({ open: { ...getState().open, blocks: nextBlocks } })
    })
    lastMutations = stub.mutations
    lastBatches = stub.batches
    return ms
  })

  // Recreated RowContext: render the production WorkRows with the same blocks, toggling only the ctx object.
  // Mirrors Turn rebuilding ctx (tasksByToolCall/hierarchy/cards) on every work-array change, which re-renders
  // every memoized row. Measured on a small dedicated root so the Transcript stays untouched.
  const hierarchy = clientTranscript.buildWorkHierarchy(blocks)
  const sameCtx: RowContext = { threadId: THREAD.id, tasksByToolCall: new Map(), childrenByParent: hierarchy.childrenByParent, children: [] }
  const freshCtx = (): RowContext => ({ threadId: THREAD.id, tasksByToolCall: new Map(), childrenByParent: hierarchy.childrenByParent, children: [] })
  const workBlocks = blocks.filter((b) => b.kind === 'tool' || (b.kind === 'assistant' && b.id.startsWith('narr-')))
  let setCtx: (ctx: RowContext) => void = () => {}
  const ctxStub = createStubRenderer([0, 0])
  const ctxRoot = createRoot(ctxStub.renderer)
  function ContextProbe() {
    const [ctx, update] = useState<RowContext>(() => sameCtx)
    setCtx = update
    return createElement(ThemeProvider, null,
      createElement(TreeGroup, { ...GROUP_TREE, inset: 2, gap: 2, open: true },
        createElement(WorkRows, { blocks: workBlocks, ctx, compact: true })))
  }
  flushSync(() => ctxRoot.render(createElement(ContextProbe)))
  const sameContext = await sample(WARMUP, SAMPLES, () => timeSync(() => setCtx(sameCtx)))
  const recreated = await sample(WARMUP, SAMPLES, () => timeSync(() => setCtx(freshCtx())))
  flushSync(() => ctxRoot.unmount())

  flushSync(() => root.unmount())
  setRowStateDefault(null)
  resetRowState()
  return {
    name: scenario.name,
    description: scenario.description,
    expansion,
    recreatedContext: { ...recreated, sameContextMedian: sameContext.median },
    oneChangedResult: { ...changed, mutations: lastMutations, batches: lastBatches },
    mountedHostNodes,
    rendererMutations,
    rendererBatches,
    workRunRows,
    openToolPanels,
  }
}

interface ViewportResult {
  name: string
  description: string
  turns: number
  toolsPerTurn: number
  hostNodesAtTop: number
  maxHostNodesWhileScrolling: number
  minHostNodesWhileScrolling: number
  scrollSteps: { anchor: number; hostNodes: number; mutations: number; batches: number; ms: number }[]
  scrollMs: { median: number; p95: number; samples: number[] }
}

function runViewportScenario(): ViewportResult {
  const TURNS = 80
  const TOOLS_PER_TURN = 25
  const allBlocks: Block[] = []
  for (let t = 0; t < TURNS; t++) {
    const { blocks: turnBlocks } = buildTurn({ kind: 'command', count: TOOLS_PER_TURN }, `turn-${t}`)
    // Make seq globally increasing so order/find logic sees a valid transcript.
    for (let i = 0; i < turnBlocks.length; i++) allBlocks.push({ ...turnBlocks[i]!, seq: t * 1000 + i + 1 } as Block)
  }
  setRowStateDefault(rowDefaultFor('none', new Set()))
  const { stub, root } = mountTranscript({ blocks: allBlocks, anchor: [1, 0] })
  const errorId = stub.find('transcript') === undefined ? 'transcript missing' : undefined
  if (errorId) throw new Error(errorId)
  const hostNodesAtTop = stub.hostNodes
  const steps: ViewportResult['scrollSteps'] = []
  const times: number[] = []
  let maxNodes = hostNodesAtTop
  let minNodes = hostNodesAtTop
  // Scroll across the 80 turns (list index 0 is the top spacer, turns are 1..80).
  for (const index of [20, 40, 60, 80]) {
    stub.resetCounters()
    const anchor: [number, number] = [index, 0]
    const ms = timeSync(() => { stub.observeList(anchor, index) })
    // Allow any scheduled measurement/effects to settle without a timer loop.
    flushSync(() => {})
    const hostNodes = stub.hostNodes
    steps.push({ anchor: index, hostNodes, mutations: stub.mutations, batches: stub.batches, ms })
    times.push(ms)
    maxNodes = Math.max(maxNodes, hostNodes)
    minNodes = Math.min(minNodes, hostNodes)
  }
  flushSync(() => root.unmount())
  setRowStateDefault(null)
  resetRowState()
  return {
    name: 'viewport-80turns-25tools',
    description: '80 turns x 25 collapsed tools in the real virtualized Transcript; scroll anchors across the list',
    turns: TURNS,
    toolsPerTurn: TOOLS_PER_TURN,
    hostNodesAtTop,
    maxHostNodesWhileScrolling: maxNodes,
    minHostNodesWhileScrolling: minNodes,
    scrollSteps: steps,
    scrollMs: { median: median(times), p95: p95(times), samples: times },
  }
}

const workResults: WorkScenarioResult[] = []
for (const scenario of WORK_SCENARIOS) workResults.push(await runWorkScenario(scenario))
const viewport = runViewportScenario()
try { rmSync(SCRATCH, { recursive: true, force: true }) } catch { /* Windows may hold a config handle briefly. */ }

const output = {
  kind: 'headless production React + GPUIX reconciler benchmark; native renderer stubbed; no native layout/paint/GPU/daemon measured',
  root: ROOT,
  nodeEnv: process.env.NODE_ENV,
  samples: SAMPLES,
  warmup: WARMUP,
  reducedMotion: process.env.KOKO_REDUCED_MOTION === '1',
  work: workResults,
  viewport,
}
const serialized = JSON.stringify(output, null, 2)
if (JSON_OUT) writeFileSync(JSON_OUT, serialized + '\n')
console.log(serialized)
