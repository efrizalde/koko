import { afterAll, beforeEach, expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import type { ReactNode } from 'react'
import type { Thread, ThreadMessageRecord, ThreadTargetState } from '../../../../packages/koko-client/src/types.ts'

// Copy the exports: the module namespace has live bindings that mock.module replaces, so restoring
// the namespace itself in afterAll would hand later test files this file's stubs.
const realVisibility = { ...await import('../native/visibility.ts') }
mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))

type RpcCall = { method: string; params: Record<string, unknown>; machineId?: string }
let calls: RpcCall[] = []
let rpcImpl: (method: string, params: Record<string, unknown>, machineId?: string) => Promise<unknown> = async () => ({})

const fakeClient = (machineId?: string) => ({
  endpoint: { url: 'ws://127.0.0.1:1/ws', token: 'test' },
  call: (method: string, params: Record<string, unknown> = {}) => {
    calls.push({ method, params, machineId })
    return rpcImpl(method, params, machineId)
  },
})

const realState = { ...await import('../state.ts') }
const emptyOpen = realState.getState().open
mock.module('../state.ts', () => ({
  ...realState,
  requireThreadClient: (_threadId: string, machineId?: string) => fakeClient(machineId),
  threadClient: (_threadId: string, machineId?: string) => fakeClient(machineId),
  machineOfThreadId: () => undefined,
}))

let liveListener: ((event: never) => void) | null = null
const realLive = { ...await import('../nav/live.ts') }
mock.module('../nav/live.ts', () => ({
  ...realLive,
  onLiveEvent: (listener: (event: never) => void) => { liveListener = listener; return () => { if (liveListener === listener) liveListener = null } },
}))
const realDockActivity = { ...await import('../dock/Activity.tsx') }
mock.module('../dock/Activity.tsx', () => ({ ...realDockActivity, useRuntimeTasks: () => ({ tasks: [] }), isActiveTask: () => false }))
const realComposer = { ...await import('../composer/store.ts') }
mock.module('../composer/store.ts', () => ({ ...realComposer, useComposer: (select: (d: never) => unknown) => select({ target: null, queued: {}, queuedHolds: {}, queuedEditing: {} } as never) }))
const realAccounts = { ...await import('../accounts/store.ts') }
mock.module('../accounts/store.ts', () => ({ ...realAccounts, useAccountsView: () => ({ primaryId: 'desk', machines: [], groups: [] }) }))
const realNav = { ...await import('../nav/store.ts') }
mock.module('../nav/store.ts', () => ({ ...realNav, useNav: (select: (s: never) => unknown) => select({ children: {} } as never) }))

const realMachines = { ...await import('../machines/index.ts') }
mock.module('../machines/index.ts', () => ({
  ...realMachines,
  machineHub: () => ({ localMachineId: 'desk', onMachineEvent: () => () => {} }),
  useMachines: () => [],
}))

const { ActivityPanels, HeldMessageAnnouncer, pendingPermissionMode, useRequestActivity } = await import('./Activity.tsx')
const { heldMessageKey, offerHeldMessageAsk, resetHeldMessageSpoken } = await import('./heldMessageSpoken.ts')
const { PATCHED_NATIVE } = await import('../native/local-build.ts')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

afterAll(() => {
  mock.module('../state.ts', () => realState)
  mock.module('../machines/index.ts', () => realMachines)
  mock.module('../native/visibility.ts', () => realVisibility)
  mock.module('../nav/live.ts', () => realLive)
  mock.module('../dock/Activity.tsx', () => realDockActivity)
  mock.module('../composer/store.ts', () => realComposer)
  mock.module('../accounts/store.ts', () => realAccounts)
  mock.module('../nav/store.ts', () => realNav)
})

beforeEach(() => {
  calls = []
  rpcImpl = async () => ({})
  resetHeldMessageSpoken()
  liveListener = null
  realState.set({ threads: [], selectedId: null, selectedMachineId: undefined, open: emptyOpen } as never)
})

function harness() {
  const children = new Map<number, number[]>()
  const custom = new Map<number, Record<string, any>>()
  const types = new Map<number, string>()
  const words = new Map<number, string>()
  let rootId = 0
  const detach = (id: number) => {
    for (const list of children.values()) {
      const at = list.indexOf(id)
      if (at >= 0) list.splice(at, 1)
    }
  }
  const renderer = {
    applyBatch(json: string) {
      const gone: number[] = []
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') {
          children.set(id, [])
          custom.set(id, {})
          types.set(id, a)
        } else if (op === 'setCustomProp') {
          custom.get(id)![a] = b
        } else if (op === 'setText') {
          words.set(id, String(a ?? ''))
        } else if (op === 'appendChild') {
          detach(a)
          children.get(id)!.push(a)
        } else if (op === 'insertBefore') {
          detach(a)
          const list = children.get(id)!
          const at = list.indexOf(b)
          list.splice(at < 0 ? list.length : at, 0, a)
        } else if (op === 'removeChild') {
          detach(a)
        } else if (op === 'destroyElement') {
          detach(id)
          gone.push(id)
        } else if (op === 'setRoot') {
          rootId = id
        }
      }
      return gone
    },
    getWindowSize: () => ({ width: 1200, height: 800 }),
    getElementBounds: () => ({ x: 100, y: 100, width: 24, height: 24 }),
    focusElement() {},
    setWindowKeyEvents() {},
    setWindowSelectionChange() {},
    addLayoutObserver: () => 1,
    removeLayoutObserver() {},
    isLayoutObserverActive: () => true,
  }
  const root = createRoot(renderer)
  const walk = (id: number, out: number[] = []) => {
    out.push(id)
    for (const child of children.get(id) ?? []) walk(child, out)
    return out
  }
  const parent = (id: number) => [...children.entries()].find(([, list]) => list.includes(id))?.[0]
  const find = (testId: string) => walk(rootId).find(id => custom.get(id)?.testId === testId)
  const findAll = (testId: string) => walk(rootId).filter(id => custom.get(id)?.testId === testId)
  return {
    close: () => { flushSync(() => root.render(null)) },
    render: (node: ReactNode) => { flushSync(() => root.render(node)) },
    find,
    findAll,
    parent,
    props: (id: number) => custom.get(id) ?? {},
    textUnder: (id: number) => walk(id).filter(n => types.get(n) === 'text').map(n => words.get(n) ?? '').filter(Boolean).join(' '),
    fire: (id: number, eventType: string, extra: Record<string, unknown> = {}) =>
      flushSync(() => handleGpuixEvent({ eventType, elementId: id, ...extra }, renderer)),
  }
}

const at = '2026-12-18T10:00:00Z'
const makeThread = (overrides: Partial<Thread> = {}): Thread => ({
  id: 'thread-1',
  title: 'Test thread',
  project_id: 'project-1',
  provider: { kind: 'claude-code', instance: 'default' },
  status: 'running',
  permission_mode: 'full-access',
  cwd: '/tmp/project',
  created_at: at,
  updated_at: at,
  pinned: false,
  last_seq: 0,
  ...overrides,
})

const makeTarget = (overrides: Partial<ThreadTargetState> = {}): ThreadTargetState => ({
  target: { provider: { kind: 'claude-code', instance: 'default' } },
  account_override: false,
  effective_permission_mode: 'full-access',
  pending_permission_mode: 'auto',
  quota_limited: false,
  ...overrides,
})

function activityData(thread: Thread, target: ThreadTargetState | null, held: ThreadMessageRecord[] = []) {
  return {
    held,
    setHeld: () => {},
    announceHeld: new Set<string>(),
    helpers: [],
    strip: null,
    active: [],
    target,
    thread: thread as Thread & { machineId?: string },
    away: null,
    machineId: undefined,
    visible: !!pendingPermissionMode(thread, target),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

function renderPanels(h: ReturnType<typeof harness>, thread: Thread, target: ThreadTargetState | null) {
  h.render(<ThemeProvider><div testId="root"><ActivityPanels threadId={thread.id} data={activityData(thread, target)} /></div></ThemeProvider>)
}

test('pendingPermissionMode filters same-mode echoes when target has not changed', () => {
  const thread = makeThread({ permission_mode: 'full-access' })
  expect(pendingPermissionMode(thread, makeTarget({ pending_permission_mode: 'full-access', effective_permission_mode: 'full-access' }))).toBeNull()
  expect(pendingPermissionMode(thread, makeTarget({ pending_permission_mode: 'auto', effective_permission_mode: 'full-access' }))).toBe('auto')
  expect(
    pendingPermissionMode(
      thread,
      makeTarget({
        target: { provider: { kind: 'codex', instance: 'default' } },
        pending_permission_mode: 'full-access',
        effective_permission_mode: 'full-access',
      }),
    ),
  ).toBe('full-access')
})

test('permission change banner shows cancel X button with tooltip and cancels via threads.update', async () => {
  const h = harness()
  const thread = makeThread({ permission_mode: 'full-access' })
  let currentTarget = makeTarget({ pending_permission_mode: 'auto', effective_permission_mode: 'full-access' })
  const gate = deferred<Thread>()
  rpcImpl = async (method) => {
    if (method === 'threads.update') return gate.promise
    if (method === 'threads.target.get') {
      currentTarget = makeTarget({ pending_permission_mode: null, effective_permission_mode: 'full-access' })
      return currentTarget
    }
    return {}
  }

  try {
    renderPanels(h, thread, currentTarget)
    const panel = h.find('permission-change-panel')!
    const apply = h.find('permission-apply')!
    const cancel = h.find('permission-cancel')!
    expect(panel).toBeDefined()
    expect(apply).toBeDefined()
    expect(cancel).toBeDefined()
    expect(h.textUnder(panel)).toContain('Permissions change to auto after this turn.')

    h.fire(cancel, 'focus')
    const tooltip = h.find('tooltip')!
    expect(tooltip).toBeDefined()
    expect(h.textUnder(tooltip)).toBe('Cancel permission change')

    h.fire(cancel, 'click')
    expect(h.props(apply).tabIndex).toBe(-1)
    expect(h.props(cancel).tabIndex).toBe(-1)
    h.fire(apply, 'click')
    h.fire(cancel, 'click')
    expect(calls).toEqual([
      { method: 'threads.update', params: { thread_id: 'thread-1', permission_mode: 'full-access' }, machineId: 'desk' },
    ])

    gate.resolve(thread)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(calls.map(c => c.method)).toEqual(['threads.update', 'threads.target.get'])
    expect(calls[1]?.params).toEqual({ thread_id: 'thread-1' })
    expect(h.props(apply).tabIndex).toBe(0)
    expect(h.props(cancel).tabIndex).toBe(0)

    renderPanels(h, thread, currentTarget)
    if (PATCHED_NATIVE) {
      expect(h.textUnder(panel)).toContain('Permissions change to auto after this turn.')
      const presence = h.parent(h.parent(panel)!)!
      const transform = h.props(presence).paintTransform
      expect(transform?.animate?.opacity).toBe(0)
      h.fire(presence, 'motionComplete', { motionGeneration: transform.generation })
    }
    expect(h.find('permission-change-panel')).toBeUndefined()
  } finally {
    h.close()
  }
})

test('permission change banner apply button sends threads.permissions.apply and reloads target', async () => {
  const h = harness()
  const thread = makeThread({ permission_mode: 'supervised' })
  const target = makeTarget({ pending_permission_mode: 'full-access', effective_permission_mode: 'supervised' })
  rpcImpl = async (method) => {
    if (method === 'threads.permissions.apply') return { ...thread, permission_mode: 'full-access' }
    if (method === 'threads.target.get') return makeTarget({ pending_permission_mode: null, effective_permission_mode: 'full-access' })
    return {}
  }

  try {
    renderPanels(h, thread, target)
    const apply = h.find('permission-apply')!
    expect(apply).toBeDefined()
    h.fire(apply, 'click')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(calls).toEqual([
      { method: 'threads.permissions.apply', params: { thread_id: 'thread-1' }, machineId: 'desk' },
      { method: 'threads.target.get', params: { thread_id: 'thread-1' }, machineId: 'desk' },
    ])
  } finally {
    h.close()
  }
})

test('permission change banner omits apply and cancel controls when another agent is selected', () => {
  const h = harness()
  const thread = makeThread({ permission_mode: 'supervised' })
  const target = makeTarget({
    target: { provider: { kind: 'codex', instance: 'default' } },
    pending_permission_mode: 'full-access',
    effective_permission_mode: 'supervised',
  })

  try {
    renderPanels(h, thread, target)
    const panel = h.find('permission-change-panel')!
    expect(panel).toBeDefined()
    expect(h.textUnder(panel)).toContain('Selected agent uses Full access with your next message.')
    expect(h.find('permission-apply')).toBeUndefined()
    expect(h.find('permission-cancel')).toBeUndefined()
  } finally {
    h.close()
  }
})


test('held row scopes sender and client to the explicit local machine, toggle holds only the headline', async () => {
  const h = harness()
  const thread = makeThread()
  const held = {
    id: 'msg-1', from_thread_id: 'sender', to_thread_id: thread.id, purpose: 'question',
    body: 'Private body words for the row.', state: 'held', delivery: 'queue', created_at: at,
    updated_at: at, held_reason: 'Private held reason.',
  } as ThreadMessageRecord
  realState.set({ threads: [
    { ...makeThread({ id: 'sender', title: 'Remote helper' }), machineId: 'studio' },
    makeThread({ id: 'sender', title: 'Local helper' }),
  ] as never })
  const data = activityData(thread, null, [held])
  try {
    h.render(<ThemeProvider><div testId="root"><HeldMessageAnnouncer threadId={thread.id} data={data} /><ActivityPanels threadId={thread.id} data={data} /></div></ThemeProvider>)
    const toggle = h.find('held-expand-msg-1')!
    expect(toggle).toBeDefined()
    expect(h.textUnder(toggle)).toContain('Local helper')
    expect(h.textUnder(toggle)).not.toContain('Private body')
    expect(h.textUnder(toggle)).not.toContain('Private held reason')
    expect(h.textUnder(h.find('held-message-msg-1')!)).toContain('Private body')
    expect(h.props(toggle)['aria-expanded']).toBe(false)
    h.fire(toggle, 'keyDown', { key: 'enter' })
    expect(h.props(toggle)['aria-expanded']).toBe(true)
    expect(h.textUnder(h.find('held-message-msg-1')!)).toContain('Private held reason')

    h.fire(h.find('held-deliver-msg-1')!, 'click')
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(calls).toEqual([
      { method: 'threads.messages.deliver', params: { message_id: 'msg-1' }, machineId: 'desk' },
    ])
    // The stack can now hide: the announcer is its sibling, so the result remains.
    const empty = activityData(thread, null, [])
    h.render(<ThemeProvider><div testId="root"><HeldMessageAnnouncer threadId={thread.id} data={empty} /><ActivityPanels threadId={thread.id} data={empty} /></div></ThemeProvider>)
    await new Promise(resolve => setTimeout(resolve, 900))
    expect(h.props(h.find('held-message-announcer')!)['aria-label']).toBe('Message delivered.')
  } finally {
    h.close()
  }
})


const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const makeHeld = (id: string, body: string, sender = 'sender'): ThreadMessageRecord => ({
  id, from_thread_id: sender, to_thread_id: 'thread-1', purpose: 'question',
  body, state: 'held', delivery: 'queue', created_at: at,
  updated_at: at, held_reason: 'Private held reason.',
} as ThreadMessageRecord)

function HeldProbe({ threadId }: { threadId: string }) {
  const data = useRequestActivity(threadId)
  return <><HeldMessageAnnouncer threadId={threadId} data={data} /><ActivityPanels threadId={threadId} data={data} /></>
}
const renderProbe = (h: ReturnType<typeof harness>, threadId = 'thread-1') =>
  h.render(<ThemeProvider><div testId="root"><HeldProbe threadId={threadId} /></div></ThemeProvider>)
const announcerLabel = (h: ReturnType<typeof harness>) => h.props(h.find('held-message-announcer')!)['aria-label'] as string

test('held arrival from empty speaks, arrival after the last row leaves speaks, rows on open stay silent', async () => {
  const h = harness()
  let held: ThreadMessageRecord[] = []
  rpcImpl = async (method) => {
    if (method === 'threads.messages.list') return { messages: held }
    if (method === 'threads.list') return { threads: [] }
    return {}
  }
  realState.set({
    threads: [makeThread({ id: 'sender', title: 'Local helper' }), makeThread({ id: 'sender-2', title: 'Second helper' })],
    selectedId: 'thread-1', selectedMachineId: undefined,
    open: { ...emptyOpen, thread: makeThread() },
  } as never)
  try {
    renderProbe(h)
    await sleep(30)
    expect(h.find('held-message-msg-1')).toBeUndefined()
    expect(announcerLabel(h)).toBe('')

    held = [makeHeld('msg-1', 'Private first body.')]
    liveListener?.({ thread_id: 'thread-1', kind: 'thread_message_held' } as never)
    await sleep(150)
    expect(h.find('held-message-msg-1')).toBeDefined()
    expect(announcerLabel(h)).toContain('Local helper')
    expect(announcerLabel(h)).toContain('Dismiss or Deliver')
    expect(announcerLabel(h)).not.toContain('Private first body')
    expect(announcerLabel(h)).not.toContain('Private held reason')

    held = []
    liveListener?.({ thread_id: 'thread-1', kind: 'thread_message_delivered' } as never)
    await sleep(500)
    expect(h.find('held-message-msg-1')).toBeUndefined()

    held = [makeHeld('msg-2', 'Private second body.', 'sender-2')]
    liveListener?.({ thread_id: 'thread-1', kind: 'thread_message_held' } as never)
    for (let i = 0; i < 30 && !announcerLabel(h).includes('Second helper'); i++) await sleep(50)
    expect(h.find('held-message-msg-2')).toBeDefined()
    expect(announcerLabel(h)).toContain('Second helper')
    expect(announcerLabel(h)).not.toContain('Private second body')

    // Switching away and back: the row is already there on open, silent.
    renderProbe(h, 'thread-2')
    await sleep(30)
    renderProbe(h, 'thread-1')
    await sleep(200)
    expect(h.find('held-message-msg-2')).toBeDefined()
    expect(announcerLabel(h)).toBe('')
  } finally {
    h.close()
  }
})

test('identical held ids do not leak across a machine switch in the same pane', async () => {
  const h = harness()
  const local = [makeHeld('msg-1', 'Local private body.')]
  const remote = [makeHeld('msg-1', 'Remote private body.')]
  let gate: ReturnType<typeof deferred<{ messages: ThreadMessageRecord[] }>> | null = null
  rpcImpl = async (method, _params, machineId) => {
    if (method === 'threads.messages.list') {
      if (gate) return gate.promise
      return { messages: machineId === 'studio' ? remote : local }
    }
    if (method === 'threads.list') return { threads: [] }
    return {}
  }
  realState.set({
    threads: [
      { ...makeThread({ id: 'sender', title: 'Remote helper' }), machineId: 'studio' },
      makeThread({ id: 'sender', title: 'Local helper' }),
    ],
    selectedId: 'thread-1', selectedMachineId: undefined,
    open: { ...emptyOpen, thread: makeThread() },
  } as never)
  try {
    renderProbe(h)
    await sleep(80)
    expect(h.textUnder(h.find('held-message-msg-1')!)).toContain('Local helper')
    expect(announcerLabel(h)).toBe('')
    h.fire(h.find('held-expand-msg-1')!, 'keyDown', { key: 'enter' })
    expect(h.props(h.find('held-expand-msg-1')!)['aria-expanded']).toBe(true)

    // Switch to the identical thread on the remote machine while its
    // held list is still loading: no old row remains to press.
    gate = deferred()
    realState.set({ selectedId: 'thread-1', selectedMachineId: 'studio' } as never)
    renderProbe(h)
    expect(h.find('held-message-msg-1')).toBeUndefined()
    gate.resolve({ messages: remote }); gate = null
    await sleep(120)
    expect(h.textUnder(h.find('held-message-msg-1')!)).toContain('Remote helper')
    expect(h.textUnder(h.find('held-message-msg-1')!)).toContain('Remote private body')
    expect(h.props(h.find('held-expand-msg-1')!)['aria-expanded']).toBe(false)
    expect(announcerLabel(h)).toBe('')

    gate = deferred()
    realState.set({ selectedId: 'thread-1', selectedMachineId: undefined } as never)
    renderProbe(h)
    expect(h.find('held-message-msg-1')).toBeUndefined()
    gate.resolve({ messages: local }); gate = null
    await sleep(120)
    expect(h.textUnder(h.find('held-message-msg-1')!)).toContain('Local helper')
    expect(h.props(h.find('held-expand-msg-1')!)['aria-expanded']).toBe(false)
    expect(announcerLabel(h)).toBe('')
  } finally {
    h.close()
  }
})

test('a delivered held line speaks in the remaining pane when its pane leaves', async () => {
  const h = harness()
  const thread = makeThread()
  const data = activityData(thread, null, [])
  const ask = 'Local helper wants to send a task. Task. Dismiss or Deliver.'
  offerHeldMessageAsk(heldMessageKey('desk', thread.id, 'msg-1'), ask)
  const pane = (name: string) => <HeldMessageAnnouncer key={name} threadId={thread.id} data={data} />
  try {
    h.render(<ThemeProvider><div testId="root">{pane('pane-a')}{pane('pane-b')}</div></ThemeProvider>)
    await sleep(150)
    const labels = h.findAll('held-message-announcer').map(id => h.props(id)['aria-label'] as string)
    expect(labels.filter(Boolean)).toEqual([ask])
    // Remove whichever pane filled its label, inside the hold. The
    // remaining pane takes the same line and speaks it there.
    const owner = labels.findIndex(Boolean)
    h.render(<ThemeProvider><div testId="root">{pane(owner === 0 ? 'pane-b' : 'pane-a')}</div></ThemeProvider>)
    await sleep(200)
    expect(announcerLabel(h)).toBe(ask)
    expect(announcerLabel(h)).not.toContain('Private')
  } finally {
    h.close()
  }
})
