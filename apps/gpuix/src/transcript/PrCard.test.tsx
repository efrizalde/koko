import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { TurnGroup } from '../../../../packages/koko-client/src/transcript.ts'
import type { PrDetailResult, PullRequestLink, ThreadId, TurnId } from '../../../../packages/koko-client/src/types.ts'
import { PrCard, PrStateWave, resetPullCacheForTest, setPullDetailForTest } from './PrCard.tsx'
import { TurnFooter } from './Turn.tsx'
import { clockTime } from './clock.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

interface TestNode {
  id: number
  type: string
  customProps: Record<string, unknown>
  style?: unknown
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
        } else if (kind === 'setStyle') {
          const node = nodes.get(id)
          if (node) node.style = value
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
  const flatten = (ids = rootChildren): TestNode[] => {
    const out: TestNode[] = []
    for (const id of ids) {
      const node = nodes.get(id)
      if (!node) continue
      out.push(node, ...flatten(node.children))
    }
    return out
  }
  return { renderer, flatten }
}

const link: PullRequestLink = {
  owner: 'efrizalde',
  repo: 'koko',
  number: 1151,
  url: 'https://github.com/efrizalde/koko/pull/1151',
  reason: 'created',
}

const mergedDetail: PrDetailResult = {
  pull_request: {
    number: 1151,
    title: '[desktop] feat(transcript): draw thread events as wavy lines between turns',
    url: link.url,
    state: 'MERGED',
    head: 'desktop/event-lines',
    base: 'main',
    is_draft: false,
    author: 'efrizalde',
    updated_at: '2026-12-18T23:08:51Z',
  },
  body: '',
  head_sha: '85158059ec4a9ec1436fe44be35ff643e43cfc6f',
  reviewers: [],
  checks: [],
  changed_files: 41,
  merged_at: '2026-12-18T23:08:51Z',
  merged_by: 'efrizalde',
}

test('PrCard omits the state wave and PrStateWave updates from the shared cache', () => {
  resetPullCacheForTest()
  setPullDetailForTest(link, mergedDetail)
  const harness = createTreeHarness()
  const root = createRoot(harness.renderer)
  try {
    flushSync(() => root.render(
      <div>
        <PrCard link={link} />
        <PrStateWave link={link} />
      </div>,
    ))
    const ids = harness.flatten().map((n) => n.customProps.testId).filter(Boolean)
    expect(ids).toContain('pr-card')
    expect(ids).toContain('pr-state')

    const cardOnly = createTreeHarness()
    const cardRoot = createRoot(cardOnly.renderer)
    try {
      flushSync(() => cardRoot.render(<PrCard link={link} />))
      const cardIds = cardOnly.flatten().map((n) => n.customProps.testId).filter(Boolean)
      expect(cardIds).toContain('pr-card')
      expect(cardIds).not.toContain('pr-state')
    } finally {
      cardRoot.unmount()
    }

    flushSync(() => resetPullCacheForTest())
    expect(harness.flatten().map((n) => n.customProps.testId)).not.toContain('pr-state')

    flushSync(() => setPullDetailForTest(link, mergedDetail))
    expect(harness.flatten().map((n) => n.customProps.testId)).toContain('pr-state')
  } finally {
    root.unmount()
    resetPullCacheForTest()
  }
})

test('TurnFooter keeps the timestamp on one line before the merged PR wave', () => {
  resetPullCacheForTest()
  setPullDetailForTest(link, mergedDetail)
  const endAt = '2026-12-18T19:23:00Z'
  const turn: TurnGroup = {
    turnId: 'turn-1' as TurnId,
    key: 'turn-1',
    startedAt: '2026-12-18T19:20:00Z',
    continuation: false,
    user: null,
    images: [],
    work: [],
    answer: {
      kind: 'assistant',
      id: 'msg-1',
      turnId: 'turn-1',
      seq: 1,
      at: endAt,
      origin: { kind: 'root' },
      messageId: 'msg-1',
      segment: 0,
      text: 'Worktrees and temp screenshots cleaned up.',
      thinking: '',
      complete: true,
    },
    liveTextId: null,
    liveThinkingId: null,
    approvals: [],
    end: {
      kind: 'turn_end',
      id: 'end-1',
      seq: 2,
      at: endAt,
      turnId: 'turn-1' as TurnId,
      stopReason: 'completed',
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
      costUsd: null,
      durationMs: 0,
      terminalMessageId: 'msg-1',
      error: null,
    },
    reverted: null,
    discarded: false,
    rewound: false,
    pulls: [{ kind: 'pull_request', id: 'pr-1', turnId: 'turn-1', seq: 1, at: '2026-12-18T19:21:30Z', link }],
    running: false,
  }
  const harness = createTreeHarness()
  const root = createRoot(harness.renderer)
  try {
    flushSync(() => root.render(<TurnFooter group={turn} threadId={'thread-1' as ThreadId} isLast={true} />))
    const nodes = harness.flatten()
    const cardIdx = nodes.findIndex((n) => n.customProps.testId === 'pr-card')
    const timeIdx = nodes.findIndex((n) => n.text === clockTime(endAt))
    const waveIdx = nodes.findIndex((n) => n.customProps.testId === 'pr-state')
    expect(cardIdx).toBeGreaterThanOrEqual(0)
    expect(timeIdx).toBeGreaterThan(cardIdx)
    const timeLabel = nodes.find(n => n.children.includes(nodes[timeIdx]!.id))
    expect(timeLabel?.style).toMatchObject({ whiteSpace: 'nowrap', flexShrink: 0 })
    expect(waveIdx).toBeGreaterThan(timeIdx)
  } finally {
    root.unmount()
    resetPullCacheForTest()
  }
})
