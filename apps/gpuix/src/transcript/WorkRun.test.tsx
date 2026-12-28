import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import { PaneProvider } from '../state.ts'
import { WorkRunRow } from './WorkRun.tsx'
import { resetRowState, setRowStateDefault } from './store.ts'
import { WorkRows, type RowContext } from './rows.tsx'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

test('a call arriving in an open run re-renders only the rows whose tree joint changed', () => {
  // A member's render reads its block's `at` (`useFresh`), and nothing below it does.
  const renders: number[] = []
  const block = (i: number) => {
    const id = `call-${i}`
    return {
      kind: 'tool', id, turnId: 'turn', seq: i + 1, origin: { kind: 'root' },
      get at() { renders.push(i); return '2026-10-01T00:00:00Z' },
      call: { id, name: 'Bash', input: { command: `echo ${i}` } },
      stream: '', output: 'ok', isError: false, complete: true,
    } as unknown as Block
  }
  const blocks = Array.from({ length: 22 }, (_, i) => block(i))
  const ctx: RowContext = { threadId: 'thread', tasksByToolCall: new Map(), childrenByParent: new Map(), children: [] }
  // The run's own header reads the first block's `at`, so the first member is left out of the counts.
  const members = () => [...new Set(renders)].filter(i => i > 0).sort((a, b) => a - b)
  setRowStateDefault(key => (key.endsWith(':group:call-0') ? true : undefined))
  const root = createRoot({ applyBatch() { return [] }, setWindowKeyEvents() {}, setWindowSelectionChange() {} })
  const render = (count: number, rowContext: RowContext) =>
    flushSync(() => root.render(<PaneProvider id="work-run-test"><WorkRunRow blocks={blocks.slice(0, count)} ctx={rowContext} /></PaneProvider>))
  try {
    render(20, ctx)
    expect(members()).toHaveLength(19)
    renders.length = 0
    render(21, ctx)
    // The old last row loses its elbow and the new one mounts.
    expect(members()).toEqual([19, 20])
    renders.length = 0
    // A rebuilt row context leaves leaf rows alone, including when the run grows in the same commit.
    render(22, { ...ctx, childrenByParent: new Map() })
    expect(members()).toEqual([20, 21])
  } finally {
    root.unmount()
    setRowStateDefault(null)
    resetRowState()
  }
})

test('a shell edit paints counts and written lines in both grouped and standalone rows', () => {
  const block: Block = {
    kind: 'tool', id: 'write', turnId: 'turn', seq: 1, origin: { kind: 'root' }, at: '2026-10-01T00:00:00Z',
    call: { id: 'write', name: 'Bash', input: { command: 'cd "$USERPROFILE/.koko"; cat > /tmp/q.py <<\'E\'\none\ntwo\nE\npython /tmp/q.py' } },
    stream: '', output: { content: 'terminal output' }, isError: false, complete: true,
  }
  const ctx: RowContext = { threadId: 'thread', tasksByToolCall: new Map(), childrenByParent: new Map(), children: [] }
  const batches: string[] = []
  const root = createRoot({
    applyBatch(json: string) { batches.push(json); return [] },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: () => 1, removeLayoutObserver() {}, isLayoutObserverActive: () => true,
  })
  setRowStateDefault(key => key.endsWith(':group:write') || key.endsWith(':tool:write') ? true : undefined)
  try {
    for (const compact of [true, false]) {
      flushSync(() => root.render(null))
      batches.length = 0
      flushSync(() => root.render(<PaneProvider id="edit-test"><WorkRows compact={compact} blocks={[block]} ctx={ctx} /></PaneProvider>))
      const drawn = batches.join('')
      expect(drawn).toContain('q.py')
      expect(drawn).toContain('"+2"')
      expect(drawn).toContain('Lines written')
      expect(drawn).toContain('diff-add')
      expect(drawn).toContain('+one\\n+two')
      expect(drawn).not.toContain('terminal output')
    }
  } finally {
    root.unmount()
    setRowStateDefault(null)
    resetRowState()
  }
})
