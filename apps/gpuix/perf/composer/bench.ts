// Headless composer input and streaming benchmark. Runs the production ComposerView
// through the installed GPUIX reconciler with a stubbed native renderer: no window,
// no GPU, no daemon, no user data. Measures JS render/commit cost per keystroke and
// the cost of a streaming state publication while the composer is mounted.
//
// Run from apps/gpuix:
//   bun perf/composer/bench.ts
//   bun perf/composer/bench.ts --scenarios typing-100k-end,chip-100k-end --json perf/composer/results.json
//
// Dynamic imports are deliberate: scratch environment variables must be set and the
// scratch draft file written before app modules load.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { ComponentType, ReactNode } from 'react'

const argv = process.argv.slice(2)
const argValue = (name: string): string | undefined => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const JSON_OUT = argValue('--json')
const ROOT = path.resolve(import.meta.dir, '..', '..')
const SCRATCH = mkdtempSync(path.join(tmpdir(), 'koko-composer-bench-'))
// The thread composer's mount effects probe the daemon; this headless bench has none.
// Expected offline rejections are ignored; anything else is still printed.
process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.message : ''
  if (/Start kokod|offline|connect/i.test(message)) return
  console.error('[composer-bench] unhandled rejection', reason)
})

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

const attachment = { id: 'asset-1', asset: 'asset-1', name: 'notes.txt', media_type: 'text/plain', size: 1024, label: 'file1', path: '', hash: 'hash-1' }
const draft = (text: string, attachments: unknown[] = []) => ({ text, attachments, quotes: [] })
const DRAFTS: [string, unknown][] = [
  ['main:thread:bench-1k', draft('a'.repeat(1024))],
  ['main:thread:bench-20k-end', draft('a'.repeat(20 * 1024))],
  ['main:thread:bench-20k-mid', draft('a'.repeat(20 * 1024))],
  ['main:thread:bench-100k-end', draft('a'.repeat(100 * 1024))],
  ['main:thread:bench-100k-mid', draft('a'.repeat(100 * 1024))],
  ['main:thread:bench-chip-20k', draft('see @file1 ' + 'a'.repeat(20 * 1024), [attachment])],
  ['main:thread:bench-chip-100k', draft('see @file1 ' + 'a'.repeat(100 * 1024), [attachment])],
  ['main:thread:bench-stream-20k', draft('a'.repeat(20 * 1024))],
  ['main:thread:bench-stream-chip-100k', draft('see @file1 ' + 'a'.repeat(100 * 1024), [attachment])],
  ['main:thread:bench-thread', draft('a'.repeat(20 * 1024))],
]
writeFileSync(path.join(process.env.KOKO_DATA_DIR, 'gpuix-ui.json'), JSON.stringify({ 'koko.composer.drafts': DRAFTS }))

const require = createRequire(path.join(ROOT, 'package.json'))
const { createElement } = await import('react') as typeof import('react')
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
const { ComposerView, Composer } = await mod<{ ComposerView: ComponentType<Record<string, unknown>>; Composer: ComponentType<{ thread: unknown }> }>('src/Composer.tsx')
const { set, getState } = await mod<{
  set: (patch: Record<string, unknown>) => void
  getState: () => { open: Record<string, unknown> }
}>('src/state.ts')
const { patch } = await mod<{ patch: (next: Record<string, unknown>) => void }>('src/composer/store.ts')
const { tokenText } = await mod<{ tokenText: (source: string, references: readonly { token: string; label: string; icon?: string }[]) => { text: string; spans: unknown[] } }>('src/composer/token-text.ts')
const { newChats } = await mod<{ newChats: { start: (input: Record<string, unknown>, create: () => Promise<unknown>) => Promise<unknown> } }>('src/composer/newChats.ts')
const { optimisticThread } = await mod<{ optimisticThread: (input: Record<string, unknown>) => Record<string, unknown> }>('../../packages/koko-client/src/newChat.ts')
const clientTranscript = await mod<{
  emptyThreadState: () => Record<string, unknown>
  applyEvent: (state: Record<string, unknown>, event: unknown) => Record<string, unknown>
}>('../../packages/koko-client/src/transcript.ts')

const AT = '2026-10-01T00:00:00Z'
const THREAD = {
  id: 'bench-thread', title: 'Synthetic composer benchmark', status: 'running',
  provider: { kind: 'claude-code', instance: 'default' },
  created_at: AT, updated_at: AT, cwd: '/workspace/koko', project_id: 'bench-project',
  permission_mode: 'supervised',
}
const PROVIDERS = [{
  kind: 'claude-code', display_name: 'Claude Code', available: true, supported_permission_modes: ['supervised'],
  supports_fork: false, supports_model_switch: true, instances: ['default'],
  models: [{ id: 'opus-5-5', display_name: 'Opus 5.5', is_default: true }, { id: 'sonnet-5-5', display_name: 'Sonnet 5.5' }],
}]

interface StubNode { id: number; type: string; props: Record<string, unknown>; children: Set<number>; parent?: number }
interface LayoutObserver { id: number; target: unknown; callback: (error: null, event: Record<string, unknown>) => void }

function createStubRenderer() {
  const nodes = new Map<number, StubNode>()
  const observers = new Map<number, LayoutObserver>()
  let nextObserver = 0
  let mutations = 0
  let batches = 0
  const native = { text: '', selection: { start: 0, end: 0 }, decorations: 0, edits: 0 }
  const drop = (id: number) => {
    const node = nodes.get(id)
    if (!node) return
    for (const child of [...node.children]) drop(child)
    if (node.parent !== undefined) nodes.get(node.parent)?.children.delete(id)
    nodes.delete(id)
  }
  const renderer = {
    applyBatch(json: string) {
      batches++
      const ops = JSON.parse(json) as [string, number, unknown, unknown][]
      mutations += ops.length
      for (const [op, id, a, b] of ops) {
        if (op === 'createElement') nodes.set(id, { id, type: String(a), props: {}, children: new Set() })
        else if (op === 'setCustomProp' || op === 'setProp') { const node = nodes.get(id); if (node) node.props[String(a)] = b }
        else if (op === 'setStyle') { const node = nodes.get(id); if (node) node.props.style = a }
        else if (op === 'setText') { const node = nodes.get(id); if (node) node.props.text = a }
        else if (op === 'appendChild' || op === 'insertBefore') {
          const parent = nodes.get(id), childId = a as number, child = nodes.get(childId)
          if (parent && child) { parent.children.add(childId); child.parent = id }
        } else if (op === 'removeChild') {
          const parent = nodes.get(id), childId = a as number, child = nodes.get(childId)
          if (parent && child) { parent.children.delete(childId); child.parent = undefined }
        } else if (op === 'destroyElement') drop(id)
      }
      return []
    },
    getElementBounds: () => null,
    addLayoutObserver(target: unknown, callback: (error: null, event: Record<string, unknown>) => void) {
      const id = ++nextObserver
      observers.set(id, { id, target, callback })
      return id
    },
    removeLayoutObserver(id: number) { observers.delete(id) },
    isLayoutObserverActive(id: number) { return observers.has(id) },
    setWindowKeyEvents() {},
    setWindowSelectionChange() {},
    getSelectedText: () => null,
    getWindowSize: () => ({ width: 1280, height: 820, scaleFactor: 1, frame: 0 }),
    getFocusedElementId: () => null,
    focusElement() {},
    registerFont() {},
    getTextSelection() { return [] },
    setTextSelection() {},
    getInputSelection() { return { ...native.selection, reversed: false, composing: false } },
    setInputSelection(_id: number, start: number, end: number) { native.selection = { start, end } },
    editInput(_id: number, edit: { start: number; end: number; text: string }) {
      native.edits++
      native.text = native.text.slice(0, edit.start) + edit.text + native.text.slice(edit.end)
      native.selection = { start: edit.start + edit.text.length, end: edit.start + edit.text.length }
    },
    setInputDecorations() { native.decorations++ },
    hitTestInputDecoration() { return null },
    promptForPaths: async () => undefined,
    readClipboard: async () => null,
  }
  const find = (testId: string): number | undefined => {
    for (const [id, node] of nodes) if (node.props.testId === testId) return id
    return undefined
  }
  return {
    renderer, native,
    get mutations() { return mutations },
    get batches() { return batches },
    get hostNodes() { return nodes.size },
    get composerId() { return find('composer') },
    resetCounters() { mutations = 0; batches = 0 },
    settleLayout() {
      for (const { target, callback } of [...observers.values()]) {
        callback(null, {
          elementId: typeof target === 'number' ? target : 0,
          rect: { x: 0, y: 0, width: 640, height: 60 },
          clippedRect: { x: 0, y: 0, width: 640, height: 60 },
          frame: 1,
        })
      }
    },
    props(testId: string) { const id = find(testId); return id === undefined ? undefined : nodes.get(id)?.props },
    fire(testId: string, payload: Record<string, unknown>) {
      const id = find(testId)
      if (id === undefined) throw new Error('No element with testId ' + testId)
      return handleGpuixEvent({ elementId: id, ...payload }, renderer)
    },
  }
}

const quantile = (values: number[], q: number): number => {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))]!
}
const median = (values: number[]) => quantile(values, 0.5)
const p95 = (values: number[]) => quantile(values, 0.95)
const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0)

function mountComposer(draftKey: string) {
  const stub = createStubRenderer()
  set({
    status: 'open',
    selectedId: THREAD.id,
    open: { ...clientTranscript.emptyThreadState(), thread: THREAD, loaded: true, blocks: [] },
    threads: [THREAD],
    projects: [],
    draft: {},
  })
  patch({ providers: PROVIDERS, accounts: [], settings: null, catalog: null, catalogLoading: null, catalogEpoch: 0, target: null, queued: {}, queuedEditing: {} })
  const root = createRoot(stub.renderer)
  const props = {
    draftKey,
    projectId: 'bench-project',
    currentThreadId: THREAD.id,
    thread: THREAD,
    provider: { kind: 'claude-code', instance: 'default' },
    providers: PROVIDERS,
    accounts: [],
    mode: 'supervised',
    onModeChange: () => {},
    onStop: async () => {},
    onSend: async () => {},
    catalogLoading: false,
    onReloadModels: async () => {},
    running: true,
  }
  flushSync(() => root.render(createElement(ThemeProvider, null, createElement(ComposerView, props))))
  stub.settleLayout()
  flushSync(() => {})
  return { stub, root }
}

function typeCharacters(stub: ReturnType<typeof createStubRenderer>, base: string, count: number, at = base.length, char = 'x') {
  const times: number[] = []
  let text = base
  let caret = at
  const id = stub.composerId
  if (id === undefined) throw new Error('composer textarea not found')
  stub.native.text = base
  stub.native.selection = { start: at, end: at }
  const before = { batches: stub.batches, mutations: stub.mutations, decorations: stub.native.decorations, edits: stub.native.edits }
  for (let i = 0; i < count; i++) {
    const next = text.slice(0, caret) + char + text.slice(caret)
    const nextCaret = caret + 1
    const sel = { start: nextCaret, end: nextCaret, reversed: false, composing: false }
    const t0 = performance.now()
    flushSync(() => {
      stub.native.text = next
      stub.native.selection = { start: nextCaret, end: nextCaret }
      handleGpuixEvent({ elementId: id, eventType: 'change', value: next, selection: sel }, stub.renderer)
    })
    times.push(performance.now() - t0)
    text = next
    caret = nextCaret
  }
  return {
    times,
    batchesPerKey: (stub.batches - before.batches) / count,
    mutationsPerKey: (stub.mutations - before.mutations) / count,
    decorationWritesPerKey: (stub.native.decorations - before.decorations) / count,
    text,
  }
}

function streamFrames(stub: ReturnType<typeof createStubRenderer>, count: number, threadId = THREAD.id) {
  const times: number[] = []
  let state = getState().open
  stub.resetCounters()
  for (let i = 0; i < count; i++) {
    const event = {
      seq: 100 + i, thread_id: threadId, turn_id: 'turn', at: AT,
      kind: 'assistant_text_delta', message_id: 'message-1', origin: { kind: 'root' }, delta: 'token ',
    }
    const next = clientTranscript.applyEvent(state, event)
    state = next
    const t0 = performance.now()
    flushSync(() => { set({ open: next }) })
    times.push(performance.now() - t0)
  }
  return { times, batches: stub.batches / count, mutations: stub.mutations / count }
}

interface ScenarioResult {
  name: string
  length: number
  count: number
  medianMs: number
  p95Ms: number
  meanMs: number
  batchesPerOp: number
  mutationsPerOp: number
  decorationWritesPerOp: number
  samples: number[]
}

function typingScenario(name: string, draftKey: string | undefined, base: string, count: number, at = base.length): ScenarioResult {
  const { stub, root } = mountComposer(draftKey ?? 'thread:bench-unseeded')
  const result = typeCharacters(stub, base, count, at)
  flushSync(() => root.unmount())
  return {
    name, length: base.length, count,
    medianMs: median(result.times), p95Ms: p95(result.times), meanMs: mean(result.times),
    batchesPerOp: result.batchesPerKey, mutationsPerOp: result.mutationsPerKey,
    decorationWritesPerOp: result.decorationWritesPerKey, samples: result.times,
  }
}

function streamScenario(name: string, draftKey: string, frames = 30): ScenarioResult {
  const { stub, root } = mountComposer(draftKey)
  flushSync(() => {})
  const result = streamFrames(stub, frames)
  flushSync(() => root.unmount())
  return {
    name, length: 0, count: frames,
    medianMs: median(result.times), p95Ms: p95(result.times), meanMs: mean(result.times),
    batchesPerOp: result.batches, mutationsPerOp: result.mutations,
    decorationWritesPerOp: 0, samples: result.times,
  }
}

/** The exported `Composer` (ThreadComposer + state subscriptions), not just the view. */
function threadComposerStreamScenario(name: string, frames = 30): ScenarioResult {
  const stub = createStubRenderer()
  set({
    status: 'open',
    selectedId: THREAD.id,
    open: { ...clientTranscript.emptyThreadState(), thread: THREAD, loaded: true, blocks: [], providerCommands: [] },
    threads: [THREAD],
    projects: [],
    draft: {},
  })
  patch({ providers: PROVIDERS, accounts: [], settings: null, catalog: null, catalogLoading: null, catalogEpoch: 0, target: null, queued: {}, queuedEditing: {} })
  const root = createRoot(stub.renderer)
  flushSync(() => root.render(createElement(ThemeProvider, null, createElement(Composer, { thread: THREAD }))))
  stub.settleLayout()
  flushSync(() => {})
  const result = streamFrames(stub, frames)
  flushSync(() => root.unmount())
  return {
    name, length: 20 * 1024, count: frames,
    medianMs: median(result.times), p95Ms: p95(result.times), meanMs: mean(result.times),
    batchesPerOp: result.batches, mutationsPerOp: result.mutations,
    decorationWritesPerOp: 0, samples: result.times,
  }
}

/** A new chat still being created (`newChats`), then streaming deltas into its open transcript. */
function freshChatStreamScenario(name: string, frames = 30): ScenarioResult {
  const stub = createStubRenderer()
  const id = 'bench-fresh-thread'
  const message = { parts: [{ type: 'text' as const, text: 'Fresh chat prompt' }] }
  const thread = optimisticThread({ id, projectId: 'bench-project', provider: { kind: 'claude-code', instance: 'default' }, permissionMode: 'supervised', message })
  set({
    status: 'open',
    selectedId: id,
    open: { ...clientTranscript.emptyThreadState(), thread, loaded: true, blocks: [], providerCommands: [] },
    threads: [thread],
    projects: [],
    draft: {},
  })
  patch({ providers: PROVIDERS, accounts: [], settings: null, catalog: null, catalogLoading: null, catalogEpoch: 0, target: null, queued: {}, queuedEditing: {} })
  newChats.start({ threadId: id, messageId: 'bench-fresh-message', message, worktree: false, thread }, () => new Promise(() => {}))
  const root = createRoot(stub.renderer)
  flushSync(() => root.render(createElement(ThemeProvider, null, createElement(Composer, { thread }))))
  stub.settleLayout()
  flushSync(() => {})
  const result = streamFrames(stub, frames, id)
  flushSync(() => root.unmount())
  return {
    name, length: 0, count: frames,
    medianMs: median(result.times), p95Ms: p95(result.times), meanMs: mean(result.times),
    batchesPerOp: result.batches, mutationsPerOp: result.mutations,
    decorationWritesPerOp: 0, samples: result.times,
  }
}

function tokenTextScenario(name: string, source: string, refs: { token: string; label: string; icon?: string }[], calls: number): ScenarioResult {
  for (let i = 0; i < 20; i++) tokenText(source, refs)
  const times: number[] = []
  let spans = 0
  for (let i = 0; i < calls; i++) {
    const t0 = performance.now()
    spans = tokenText(source, refs).spans.length
    times.push(performance.now() - t0)
  }
  return {
    name, length: source.length, count: calls,
    medianMs: median(times), p95Ms: p95(times), meanMs: mean(times),
    batchesPerOp: spans, mutationsPerOp: 0, decorationWritesPerOp: 0, samples: times,
  }
}

const base1k = 'a'.repeat(1024)
const base20k = 'a'.repeat(20 * 1024)
const base100k = 'a'.repeat(100 * 1024)
const ALL: [string, () => ScenarioResult][] = [
  ['typing-empty', () => typingScenario('typing-empty', undefined, '', 40)],
  ['typing-1k-end', () => typingScenario('typing-1k-end', 'thread:bench-1k', base1k, 40)],
  ['typing-20k-end', () => typingScenario('typing-20k-end', 'thread:bench-20k-end', base20k, 40)],
  ['typing-20k-middle', () => typingScenario('typing-20k-middle', 'thread:bench-20k-mid', base20k, 40, 10 * 1024)],
  ['typing-100k-end', () => typingScenario('typing-100k-end', 'thread:bench-100k-end', base100k, 20)],
  ['typing-100k-middle', () => typingScenario('typing-100k-middle', 'thread:bench-100k-mid', base100k, 20, 50 * 1024)],
  ['chip-20k-end', () => typingScenario('chip-20k-end', 'thread:bench-chip-20k', 'see @file1 ' + base20k, 30)],
  ['chip-100k-end', () => typingScenario('chip-100k-end', 'thread:bench-chip-100k', 'see @file1 ' + base100k, 15)],
  ['stream-empty', () => streamScenario('stream-empty', 'thread:bench-no-draft')],
  ['stream-draft-20k', () => streamScenario('stream-draft-20k', 'thread:bench-stream-20k')],
  ['stream-draft-chip-100k', () => streamScenario('stream-draft-chip-100k', 'thread:bench-stream-chip-100k')],
  ['stream-thread-composer-20k', () => threadComposerStreamScenario('stream-thread-composer-20k')],
  ['stream-fresh-chat-composer', () => freshChatStreamScenario('stream-fresh-chat-composer')],
  ['token-text-100k-refs', () => tokenTextScenario('token-text-100k-refs', 'see @file1 @file2 @file3 ' + base100k, [
    { token: '@file1', label: 'file1', icon: 'x' }, { token: '@file2', label: 'file2', icon: 'x' }, { token: '@file3', label: 'file3' },
  ], 30)],
  ['token-text-adversarial', () => tokenTextScenario('token-text-adversarial', `${'@'.repeat(20_000)} @match ${'@'.repeat(20_000)}`, [
    { token: '@match', label: 'match' }, { token: '!missing', label: 'missing' },
  ], 10)],
]
const only = argValue('--scenarios')?.split(',')
const scenarios = ALL.filter(([name]) => !only || only.includes(name)).map(([, run]) => run())
const results = { scenarios }
if (JSON_OUT) writeFileSync(path.join(ROOT, JSON_OUT), JSON.stringify(results, null, 2))
for (const s of scenarios) console.log(JSON.stringify(s))
try { rmSync(SCRATCH, { recursive: true, force: true }) } catch {}
process.exit(0)
