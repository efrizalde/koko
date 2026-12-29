import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { ReactNode } from 'react'
import {
  groupTurns,
  threadPalParticipants,
  type Block,
  type PalConsultationBlock,
} from '../../../../packages/koko-client/src/transcript.ts'
import { palMentionPart } from '../../../../packages/koko-client/src/userInput.ts'
import type { Pal, Thread } from '../../../../packages/koko-client/src/types.ts'
import { getPals, setPalsState } from '../pals/store.ts'
import { ThreadParticipantsPopover } from '../pals/ThreadParticipantsPopover.tsx'
import { ThemeProvider } from '../ui.tsx'
import { onComposerInsertChip } from '../composer/store.ts'
import { PalConsultationRow } from './PalConsultationRow.tsx'
import { Turn } from './Turn.tsx'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

function harness() {
  const children = new Map<number, number[]>()
  const custom = new Map<number, Record<string, any>>()
  const writes: string[] = []
  let rootId = 0
  const detach = (id: number) => {
    for (const list of children.values()) {
      const at = list.indexOf(id)
      if (at >= 0) list.splice(at, 1)
    }
  }
  const renderer = {
    applyBatch(json: string) {
      writes.push(json)
      const gone: number[] = []
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') { children.set(id, []); custom.set(id, {}) }
        else if (op === 'setCustomProp') custom.get(id)![a] = b
        else if (op === 'appendChild') { detach(a); children.get(id)!.push(a) }
        else if (op === 'insertBefore') { detach(a); const list = children.get(id)!; const at = list.indexOf(b); list.splice(at < 0 ? list.length : at, 0, a) }
        else if (op === 'removeChild') detach(a)
        else if (op === 'destroyElement') { detach(id); gone.push(id) }
        else if (op === 'setRoot') rootId = id
      }
      return gone
    },
    setWindowKeyEvents() {},
    setWindowSelectionChange() {},
    addLayoutObserver: () => 1,
    removeLayoutObserver() {},
    isLayoutObserverActive: () => true,
    focusElement() {},
  }
  const root = createRoot(renderer)
  const walk = (id: number, out: number[] = []) => {
    out.push(id)
    for (const child of children.get(id) ?? []) walk(child, out)
    return out
  }
  return {
    render: (node: ReactNode) => { flushSync(() => root.render(node)) },
    text: () => writes.join(''),
    findByTestId: (testId: string) => walk(rootId).find((id) => custom.get(id)?.testId === testId),
    fire: (id: number, payload: Record<string, unknown>) => flushSync(() => handleGpuixEvent({ elementId: id, ...payload }, renderer)),
    unmount: () => flushSync(() => root.unmount()),
  }
}

const at = new Date(2026, 9, 25, 10, 0).toISOString()
const livePal: Pal = {
  id: 'pal-rev',
  version: 1,
  status: 'active',
  built_in: false,
  pinned: false,
  hidden: false,
  created_at: at,
  updated_at: at,
  last_activity_at: at,
  thread_ids: [],
  consultation_thread_ids: [],
  profile: {
    name: 'Reviewer',
    description: 'Checks diffs carefully',
    avatar: { kind: 'emoji', emoji: 'R' },
    hue: 200,
    soul: '',
    user_context: '',
    system_prompt: '',
    capabilities: { model: 'claude-sonnet-4-5', tools: [] },
  },
} as unknown as Pal

function makeBlock(overrides: Partial<PalConsultationBlock> = {}): PalConsultationBlock {
  return {
    kind: 'pal_consultation',
    id: 'c-1',
    consultationId: 'c-1',
    sourceMessageId: 'u-1',
    turnId: 'u-1',
    at,
    seq: 2,
    palId: livePal.id,
    palName: 'Reviewer',
    palAvatar: livePal.profile.avatar,
    palHue: 200,
    laneThreadId: 'lane-1',
    text: 'Looks clean overall.',
    status: 'completed',
    error: null,
    durationMs: 1200,
    tools: [{ id: 'tool-1', name: 'Read', summary: 'src/index.ts', completed: true, is_error: false }],
    ...overrides,
  }
}

test('completed Pal consultation renders prose, tool summary, and Reply inserts mention chip', () => {
  const before = getPals().pals
  setPalsState({ pals: [livePal] })
  const inserted: unknown[] = []
  const off = onComposerInsertChip('main:thread:t-1', (part) => inserted.push(part))
  const h = harness()
  try {
    h.render(<ThemeProvider><PalConsultationRow block={makeBlock()} threadId="t-1" /></ThemeProvider>)
    const out = h.text()
    expect(out).toContain('Reviewer')
    expect(out).toContain('Used 1 tool')
    expect(out).toContain('Looks clean overall.')
    expect(out).toContain('Reply')

    const replyId = h.findByTestId('pal-consultation-reply:c-1')
    expect(replyId).toBeDefined()
    h.fire(replyId!, { eventType: 'click' })
    expect(inserted).toEqual([palMentionPart({ id: livePal.id, name: 'Reviewer' })])
  } finally {
    off()
    h.unmount()
    setPalsState({ pals: before })
  }
})

test('streaming Pal consultation shows working state and Stop button', () => {
  const before = getPals().pals
  setPalsState({ pals: [livePal] })
  const h = harness()
  try {
    const block = makeBlock({
      status: 'running',
      text: 'Checking edge cases',
      tools: [{ id: 'tool-2', name: 'Search', summary: 'Looking up callers', completed: false }],
    })
    h.render(<ThemeProvider><PalConsultationRow block={block} threadId="t-1" /></ThemeProvider>)
    const out = h.text()
    expect(out).toContain('Looking up callers')
    expect(h.findByTestId('pal-consultation-stop:c-1')).toBeDefined()
    expect(h.findByTestId('pal-consultation-reply:c-1')).toBeUndefined()
  } finally {
    h.unmount()
    setPalsState({ pals: before })
  }
})

test('failed and stopped Pal consultations show Retry and preserve partial text', () => {
  const before = getPals().pals
  setPalsState({ pals: [livePal] })
  const h = harness()
  try {
    h.render(
      <ThemeProvider>
        <PalConsultationRow block={makeBlock({ status: 'failed', text: '', error: 'Model unavailable.' })} threadId="t-1" />
      </ThemeProvider>,
    )
    expect(h.text()).toContain('Model unavailable.')
    expect(h.findByTestId('pal-consultation-retry:c-1')).toBeDefined()

    h.render(
      <ThemeProvider>
        <PalConsultationRow block={makeBlock({ status: 'stopped', text: 'Partial finding here.' })} threadId="t-1" />
      </ThemeProvider>,
    )
    expect(h.text()).toContain('Partial finding here.')
    expect(h.text()).toContain('Stopped')
    expect(h.findByTestId('pal-consultation-retry:c-1')).toBeDefined()
  } finally {
    h.unmount()
    setPalsState({ pals: before })
  }
})

test('deleted Pal falls back to snapshotted name and avatar cleanly', () => {
  const before = getPals().pals
  setPalsState({ pals: [] })
  const h = harness()
  try {
    const block = makeBlock({ palId: 'pal-gone', palName: 'Former Pal', palAvatar: null, palHue: 45 })
    h.render(<ThemeProvider><PalConsultationRow block={block} threadId="t-1" /></ThemeProvider>)
    expect(h.text()).toContain('Former Pal')
    expect(h.text()).toContain('Looks clean overall.')
  } finally {
    h.unmount()
    setPalsState({ pals: before })
  }
})

test('Pal-only turn does not render primary agent Working header even when threadRunning is true', () => {
  const before = getPals().pals
  setPalsState({ pals: [livePal] })
  const h = harness()
  try {
    const blocks: Block[] = [
      {
        kind: 'user',
        id: 'u-1',
        turnId: 'u-1',
        at,
        seq: 1,
        pal_mentions: [{ pal_id: livePal.id, display_name: 'Reviewer' }],
        message: { parts: [palMentionPart({ id: livePal.id, name: 'Reviewer' }), { type: 'text', text: ' review this' }] },
      },
      makeBlock({ status: 'running', text: 'Reading now' }),
    ]
    const [group] = groupTurns(blocks)
    expect(group!.running).toBe(false)
    h.render(<ThemeProvider><Turn group={group!} threadId="t-1" isLast threadRunning /></ThemeProvider>)
    const out = h.text()
    expect(out).not.toContain('working-header')
    expect(out).toContain('Reading now')
  } finally {
    h.unmount()
    setPalsState({ pals: before })
  }
})

test('ThreadParticipantsPopover summarizes participants and caps visible avatars at 3', () => {
  const before = getPals().pals
  setPalsState({ pals: [livePal] })
  const h = harness()
  try {
    const thread = {
      id: 't-1',
      title: 'Auth refactor',
      project_id: 'p-1',
      provider: { kind: 'claude-code', instance: 'default' },
      model: 'claude-opus-4-5',
      status: 'idle',
      permission_mode: 'supervised',
      created_at: at,
      updated_at: at,
    } as Thread
    const participants = threadPalParticipants([
      makeBlock({ id: 'c1', consultationId: 'c1', palId: livePal.id, palName: 'Reviewer' }),
      makeBlock({ id: 'c2', consultationId: 'c2', palId: 'p2', palName: 'Planner' }),
      makeBlock({ id: 'c3', consultationId: 'c3', palId: 'p3', palName: 'Writer' }),
      makeBlock({ id: 'c4', consultationId: 'c4', palId: 'p4', palName: 'Tester' }),
    ])
    expect(participants).toHaveLength(4)
    h.render(<ThemeProvider><ThreadParticipantsPopover thread={thread} participants={participants} /></ThemeProvider>)
    expect(h.findByTestId('thread-participants-trigger')).toBeDefined()
    expect(h.text()).toContain('+1')
    expect(h.text()).toContain('4 Pals in this thread')
  } finally {
    h.unmount()
    setPalsState({ pals: before })
  }
})
