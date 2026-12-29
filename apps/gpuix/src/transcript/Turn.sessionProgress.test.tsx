import { afterEach, expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { TurnGroup } from '../../../../packages/koko-client/src/transcript.ts'
import type { ThreadId, TurnId } from '../../../../packages/koko-client/src/types.ts'
import { Turn } from './Turn.tsx'
import { applySessionProgress, clearSessionProgress } from './sessionProgress.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

interface TestNode {
  id: number
  type: string
  customProps: Record<string, unknown>
  text?: string
  children: number[]
}

function createTreeHarness() {
  const nodes = new Map<number, TestNode>()
  let rootChildren: number[] = []
  const renderer = {
    applyBatch(json: string) {
      for (const op of JSON.parse(json) as unknown[]) {
        const [kind, id, value, extra] = op as [string, number, unknown, unknown]
        if (kind === 'createElement') {
          nodes.set(id, { id, type: String(value), customProps: {}, children: [] })
        } else if (kind === 'destroyElement') {
          nodes.delete(id)
        } else if (kind === 'setCustomProp') {
          const node = nodes.get(id)
          if (node) node.customProps[String(value)] = extra
        } else if (kind === 'setText') {
          const node = nodes.get(id)
          if (node) node.text = String(value)
        } else if (kind === 'appendChild') {
          const child = Number(value)
          const parent = nodes.get(id)
          if (parent) parent.children.push(child)
          else rootChildren.push(child)
        } else if (kind === 'insertBefore') {
          const child = Number(value)
          const before = extra == null ? -1 : Number(extra)
          const parent = nodes.get(id)
          const list = parent ? parent.children : rootChildren
          const idx = before >= 0 ? list.indexOf(before) : -1
          if (idx >= 0) list.splice(idx, 0, child)
          else list.push(child)
        } else if (kind === 'removeChild') {
          const child = Number(value)
          const parent = nodes.get(id)
          if (parent) parent.children = parent.children.filter((c) => c !== child)
          else rootChildren = rootChildren.filter((c) => c !== child)
        } else if (kind === 'setRoot') {
          rootChildren = [id]
        }
      }
      return []
    },
    setWindowKeyEvents() {},
    setWindowSelectionChange() {},
  }
  const flatten = (): TestNode[] => {
    const out: TestNode[] = []
    const visit = (id: number) => {
      const node = nodes.get(id)
      if (!node) return
      out.push(node)
      for (const child of node.children) visit(child)
    }
    for (const id of rootChildren) visit(id)
    return out
  }
  return { renderer, flatten }
}

afterEach(() => {
  clearSessionProgress()
})

test('Turn shows provider logo and waking label during startup, then transitions to Working for and Thinking', () => {
  const threadId = 'thread-wake' as ThreadId
  const turnId = 'turn-wake' as TurnId
  const startedAt = new Date(Date.now() - 2500).toISOString()
  const group: TurnGroup = {
    key: turnId,
    turnId,
    startedAt,
    user: null,
    images: [],
    work: [],
    answer: null,
    liveTextId: null,
    liveThinkingId: null,
    approvals: [],
    end: null,
    reverted: null,
    discarded: false,
    rewound: false,
    continuation: false,
    running: true,
  }

  applySessionProgress({
    thread_id: threadId,
    turn_id: turnId,
    provider: 'antigravity',
    phase: 'waking',
  })

  const harness = createTreeHarness()
  const root = createRoot(harness.renderer)
  try {
    flushSync(() => root.render(<Turn group={group} threadId={threadId} isLast={true} threadRunning={true} />))
    const wakingNodes = harness.flatten()
    expect(wakingNodes.some((n) => n.customProps.testId === 'session-startup')).toBe(true)
    expect(wakingNodes.some((n) => n.text === 'Waking up Antigravity')).toBe(true)
    expect(wakingNodes.some((n) => n.type === 'img' && String(n.customProps.src ?? '').includes('antigravity'))).toBe(true)
    expect(wakingNodes.some((n) => n.text === 'Thinking')).toBe(false)
    expect(wakingNodes.some((n) => n.text?.startsWith('Working for '))).toBe(false)

    flushSync(() => {
      applySessionProgress({
        thread_id: threadId,
        turn_id: turnId,
        provider: 'antigravity',
        phase: 'waking',
        finished: true,
      })
    })
    const workingNodes = harness.flatten()
    expect(workingNodes.some((n) => n.customProps.testId === 'session-startup')).toBe(false)
    expect(workingNodes.some((n) => n.text?.startsWith('Working for '))).toBe(true)
    expect(workingNodes.some((n) => n.text === 'Thinking')).toBe(true)
  } finally {
    root.unmount()
  }
})
