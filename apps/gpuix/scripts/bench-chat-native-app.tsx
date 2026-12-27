// Fixture app for scripts/bench-chat-native.ts: production Transcript in a real GPUIX window on a
// synthetic 50-group work history (no daemon, no user data). A local control server clicks "Worked for",
// scrolls the transcript and reports renderer/tree counts plus JS-side timing. Metrics and frame costs
// are collected by the parent runner from stderr ([koko-submit], [koko-work]).
//
// Not meant to be run directly: launch through scripts/bench-chat-native.ts, which sets scratch env.
import '../src/native/local-build.ts'
import { useLayoutEffect, useState } from 'react'
import { BoundedMarkdown } from '../src/transcript/markdown.tsx'
import { useStreamEffects } from '../src/transcript/motion.tsx'
import { installUiFont } from '../src/platform/fonts.ts'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { render, useGpuixRequired } from '@gpuix/react'
import { emptyThreadState, type Block } from '../../../packages/koko-client/src/transcript.ts'
import { set } from '../src/state.ts'
import { ThemeProvider } from '../src/ui.tsx'
import { Transcript } from '../src/Transcript.tsx'
import { setRowStateDefault } from '../src/transcript/store.ts'
import { assertScratchEnv } from '../src/requests/harness.ts'

assertScratchEnv(process.env)

const AT = '2026-10-01T00:00:00Z'
const THREAD = {
  id: 'bench-native-thread', title: 'Synthetic native chat benchmark', status: 'idle',
  provider: { kind: 'claude-code', instance: 'default' },
  created_at: AT, updated_at: AT, cwd: path.resolve(import.meta.dir, '..'), project_id: 'bench-project',
}
const inner = process.env.KOKO_BENCH_INNER
const GROUPS = inner ? 2 : 50
const PER_GROUP = inner === 'terminal' ? 2 : 5
const MARKER = 'native-bench-marker'

function tool(turnId: string, index: number): Block {
  const id = `tool-${turnId}-${index}`
  const file_path = '/workspace/src/file-' + index + '.ts'
  const source = Array.from({ length: inner === 'read' ? 6 : 20 }, (_, i) => 'export const item' + i + ' = ' + i).join('\n')
  const terminal = inner === 'terminal' ? Array.from({ length: 32 }, (_, i) =>
    `${i}: ` + 'const renderer = createTestRenderer({ theme: "dark" }); '.repeat(4)).join('\n') : undefined
  const command = terminal ? 'powershell.exe -Command ' + 'Get-Content src/transcript/WorkRun.tsx | Select-Object -First 50; '.repeat(3)
    : index === 0 ? `bun test ${MARKER}-${index}.test.ts` : `bun test src/part-${index}.test.ts`
  return {
    kind: 'tool', id, turnId, at: AT, seq: 10 + index, origin: { kind: 'root' },
    call: inner === 'edit' ? { id, name: 'Edit', input: { file_path, old_string: source, new_string: source.replace('item10', 'updated') } }
      : inner === 'read' ? { id, name: 'Read', input: { file_path } }
      : { id, name: 'Bash', input: { command } },
    stream: '', output: inner === 'read' ? source : terminal ?? `ok ${index}\n`, isError: false, complete: true,
  } as Block
}

function buildBlocks(): Block[] {
  const turnId = 'bench-turn'
  const blocks: Block[] = [{
    kind: 'user', id: 'user-bench-turn', turnId, at: AT, seq: 1,
    message: { parts: [{ type: 'text', text: 'Run the native work-history benchmark.' }] },
  } as Block]
  let seq = 10
  for (let g = 0; g < GROUPS; g++) {
    if (g > 0) {
      const id = `narr-${g}`
      blocks.push({
        kind: 'assistant', id, messageId: id, segment: 0, turnId, at: AT, seq: seq++,
        origin: { kind: 'root' }, complete: true, thinkingComplete: true, thinking: '',
        text: `Step ${g} finished; the next group follows.`,
      } as Block)
    }
    for (let i = 0; i < PER_GROUP; i++) blocks.push({ ...tool(turnId, g * PER_GROUP + i), seq: seq++ } as Block)
  }
  const answerId = 'answer-bench-turn'
  blocks.push({
    kind: 'assistant', id: answerId, messageId: answerId, segment: 0, turnId, at: AT, seq: 900_000,
    origin: { kind: 'root' }, complete: true, thinkingComplete: true, thinking: '', text: 'Done. All checks passed.\n\nFinal answer paragraph.',
  } as Block, {
    kind: 'turn_end', id: 'end-bench-turn', turnId, at: AT, seq: 999_999,
    stopReason: 'completed', durationMs: 1200, error: null, terminalMessageId: answerId,
    costUsd: null, usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 },
  } as Block)
  return blocks
}

const blocks = buildBlocks()
const firstToolIds = new Set<string>()
for (let g = 0; g < GROUPS; g++) firstToolIds.add(`tool-bench-turn-${g * PER_GROUP}`)
// Saved disclosure state: every group open and its first terminal open (the expensive reopen pattern);
// the turn's "Worked for" fold starts closed and is opened by the benchmark click.
setRowStateDefault((key) => {
  const [, kind, id] = key.split(':')
  if (inner) return kind === 'work'
  if (kind === 'work') return false
  if (kind === 'group') return true
  if (kind === 'tool') return firstToolIds.has(id!)
  return undefined
})
set({ status: 'open', selectedId: THREAD.id, open: { ...emptyThreadState(), thread: THREAD as never, loaded: true, blocks }, threads: [THREAD as never], projects: [] })

interface TreeNode { id: number; testId?: string; type?: string; customProps?: Record<string, unknown>; children?: TreeNode[] }
interface RendererLike {
  getAutomationTree(): string
  getElementBounds(id: number): { x: number; y: number; width: number; height: number } | null
  getPaintedText(): string[]
  getRetainedElementCount?(): number
  getBridgeStats?(): unknown
  getMemoryStats?(): unknown
  getListScrollTop(id: number): number[] | null
  scrollToItem(id: number, index: number, offset?: number): void
  simulateClick(x: number, y: number, button?: number, modifiers?: string): void
  simulateScrollWheel(x: number, y: number, deltaX: number, deltaY: number, modifiers?: string): void
}
const retainedCount = (r: RendererLike): number | null => (typeof r.getRetainedElementCount === 'function' ? r.getRetainedElementCount() : null)
let renderer: RendererLike | undefined

function treeNodes(): TreeNode[] | null {
  if (!renderer) return []
  try {
    const parsed = JSON.parse(renderer.getAutomationTree()) as TreeNode | TreeNode[] | null
    const out: TreeNode[] = []
    const stack: TreeNode[] = Array.isArray(parsed) ? [...parsed] : parsed ? [parsed] : []
    for (let n = 0; stack.length && n < 200_000; n++) {
      const node = stack.pop()!
      out.push(node)
      for (const child of node.children ?? []) stack.push(child)
    }
    return out
  } catch { return null }
}
function findTestId(testId: string): TreeNode | undefined {
  return treeNodes()?.find((node) => node.testId === testId)
}
function countPrefix(prefix: string): number | null {
  const nodes = treeNodes()
  if (!nodes) return null
  let count = 0
  for (const node of nodes) if (node.testId?.startsWith(prefix)) count++
  return count
}

let append: ((text: string) => void) | undefined
function StreamFixture() {
  const [text, setText] = useState('~~~diff\n' + '-const previous = 1\n+const next = 2\n'.repeat(4) + '~~~\n')
  const stream = useStreamEffects(text, true)
  useLayoutEffect(() => {
    append = chunk => setText(previous => previous + chunk)
    return () => { append = undefined }
  }, [])
  return <BoundedMarkdown text={text} stream={stream} />
}

function Fixture() {
  const host = useGpuixRequired()
  useLayoutEffect(() => { installUiFont(host) }, [host])
  renderer = host as unknown as RendererLike
  return <div testId="bench-root" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%' }}>
    {process.env.KOKO_BENCH_STREAM ? <StreamFixture /> : <Transcript />}
  </div>
}

const server = Bun.serve({
  port: 0, hostname: '127.0.0.1', idleTimeout: 255,
  async fetch(req) {
    if (!renderer) return Response.json({ error: 'not rendered' }, { status: 503 })
    const body = await req.json().catch(() => ({})) as { action?: string; row?: boolean; open?: boolean }
    try {
      if (append && body.action === 'stream') {
        const start = performance.now()
        for (let i = 0; i < 100; i++) {
          append(i === 99 ? 'painted100' : 'more text ')
          await Bun.sleep(16)
        }
        while (!renderer.getPaintedText().some(line => line.includes('painted100'))) {
          if (performance.now() - start > 15000) throw new Error('Final streaming text was not painted')
          await Bun.sleep(5)
        }
        return Response.json({ chunks: 100, elapsedMs: performance.now() - start })
      }
      if (inner && body.action === 'toggle') {
        // Distance to the next group cancels scrolling and tracks the actual disclosure height.
        const nodes = treeNodes()
        function lookup(testId: string) {
          const node = nodes?.find(n => n.testId === testId)
          if (!node) throw new Error('Missing ' + testId)
          return node.id
        }
        const first = lookup('work-run-tool-bench-turn-0')
        const next = lookup('work-run-tool-bench-turn-' + PER_GROUP)
        const target = body.row ? lookup('tool-row-tool-bench-turn-0') : first
        const rect = renderer.getElementBounds(target)
        if (!rect || rect.y < 0 || rect.y + rect.height > (inner === 'terminal' ? 1040 : 820)) throw new Error('Click target outside viewport: ' + JSON.stringify(rect))
        const gap = () => renderer!.getElementBounds(next)!.y - renderer!.getElementBounds(first)!.y
        const initial = gap()
        let height = initial
        let firstChangeMs: number | undefined
        let lastChangeMs = 0
        const start = performance.now()
        renderer.simulateClick(rect.x + 10, rect.y + rect.height / 2, 0)
        while (performance.now() - start < 8000) {
          await Bun.sleep(5)
          const current = gap()
          const elapsed = performance.now() - start
          if (current !== height) {
            firstChangeMs ??= elapsed
            lastChangeMs = elapsed
            height = current
          }
          if ((height - initial) * (body.open ? 1 : -1) > 1 && elapsed - lastChangeMs >= 150) {
            return Response.json({ firstChangeMs, lastChangeMs, delta: height - initial })
          }
        }
        throw new Error('No stable change at ' + JSON.stringify({ rect, initial, height }))
      }
      if (body.action === 'ready') {
        const header = findTestId('worked-bench-turn')
        const painted = header && renderer.getPaintedText().some((line) => line.includes('Worked for'))
        return Response.json({ ready: !!painted, header: !!header, retained: retainedCount(renderer), workRuns: countPrefix('work-run-') })
      }
      if (body.action === 'metrics') {
        const nodes = treeNodes()
        return Response.json({
          retained: retainedCount(renderer),
          bridge: renderer.getBridgeStats ? renderer.getBridgeStats() : null,
          memory: renderer.getMemoryStats ? renderer.getMemoryStats() : null,
          rssBytes: process.memoryUsage.rss(),
          cpuMicros: process.cpuUsage(),
          treeNodes: nodes ? nodes.length : null,
          workRuns: countPrefix('work-run-'),
          toolRows: countPrefix('tool-row-'),
          toolPanels: countPrefix('tool-panel-'),
          slots: countPrefix('transcript-slot:'),
        })
      }
      if (body.action === 'light-metrics') {
        const list = findTestId('transcript')
        return Response.json({
          anchor: list ? renderer.getListScrollTop(list.id) : null,
          retained: retainedCount(renderer),
          bridge: renderer.getBridgeStats ? renderer.getBridgeStats() : null,
          memory: renderer.getMemoryStats ? renderer.getMemoryStats() : null,
        })
      }
      if (body.action === 'click-header') {
        const header = findTestId('worked-bench-turn')
        if (!header) throw new Error('worked header not found')
        const bounds = renderer.getElementBounds(header.id)
        if (!bounds) throw new Error('worked header has no bounds')
        const t0 = performance.now()
        renderer.simulateClick(bounds.x + Math.min(40, bounds.width / 2), bounds.y + bounds.height / 2, 0, undefined)
        return Response.json({ clickMs: performance.now() - t0, bounds })
      }
      if (body.action === 'scroll-top') {
        const list = findTestId('transcript')
        if (!list) throw new Error('transcript not found')
        renderer.scrollToItem(list.id, 1, 0)
        return Response.json({ ok: true })
      }
      return Response.json({ error: `unknown action ${body.action}` }, { status: 400 })
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 })
    }
  },
})

const controlFile = path.join(process.env.KOKO_CLIENT_CONFIG_DIR!, 'chat-bench-control.json')
writeFileSync(controlFile, JSON.stringify({ port: server.port, pid: process.pid }))
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Chat native benchmark', width: inner === 'terminal' ? 780 : 1280, height: inner === 'terminal' ? 1040 : 820, focus: false })
process.stdin.on('end', () => { server.stop(true); process.exit(0) })
process.stdin.on('close', () => { server.stop(true); process.exit(0) })
