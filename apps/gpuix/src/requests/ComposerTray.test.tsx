import { afterAll, expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { PATCHED_NATIVE } from '../native/local-build.ts'

mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
// A fake daemon queue behind the real store: queue.move swaps the named neighbors, queue.list reads it back.
const moveCalls: { thread_id: string; id: string; anchor_id: string }[] = []
const mergeCalls: { thread_id: string; id: string; into_id: string }[] = []
const resumeCalls: { thread_id: string; turn_id: string }[] = []
const stopCalls: { thread_id: string; task_id?: string }[] = []
const pauseCalls: { thread_id: string; id: string; paused: boolean }[] = []
let serverQueue: { id: string; thread_id: string; message: unknown; paused?: boolean }[] = []
const client = {
  endpoint: { url: 'ws://127.0.0.1:1/ws', token: 'test' },
  info: { features: ['queue.pause.v1', 'pals.queue.join.v1'] },
  call: (method: string, params: Record<string, string> = {}) => {
    if (method === 'queue.move') {
      moveCalls.push({ thread_id: params.thread_id, id: params.id, anchor_id: params.anchor_id })
      const at = serverQueue.findIndex(q => q.id === params.id), anchorAt = serverQueue.findIndex(q => q.id === params.anchor_id)
      if (at >= 0 && anchorAt >= 0) [serverQueue[at], serverQueue[anchorAt]] = [serverQueue[anchorAt], serverQueue[at]]
      return Promise.resolve({})
    }
    if (method === 'queue.merge') {
      mergeCalls.push({ thread_id: params.thread_id, id: params.id, into_id: params.into_id })
      serverQueue = serverQueue.filter(q => q.id !== params.id)
      return Promise.resolve({})
    }
    if (method === 'queue.resume') { resumeCalls.push({ thread_id: params.thread_id, turn_id: params.turn_id }); return Promise.resolve({}) }
    if (method === 'tasks.stop') {
      stopCalls.push({ thread_id: params.thread_id, ...(params.task_id ? { task_id: params.task_id } : {}) })
      return Promise.resolve({})
    }
    if (method === 'queue.set_paused') {
      pauseCalls.push({ thread_id: params.thread_id, id: params.id, paused: params.paused as unknown as boolean })
      serverQueue = serverQueue.map(q => q.id === params.id ? { ...q, paused: params.paused as unknown as boolean } : q)
      return Promise.resolve({})
    }
    if (method === 'queue.list') return Promise.resolve({ messages: serverQueue })
    return Promise.resolve({})
  },
}
// A copy, not the namespace: Bun patches a mocked module's namespace in place, so the namespace itself would become the mock.
const realState = { ...(await import('../state.ts')) }
mock.module('../state.ts', () => ({ ...realState, getClient: () => client, localClient: () => client, threadClient: () => client, requireThreadClient: () => client, projectClient: () => client }))
// Module mocks outlive this file in Bun's one test process: hand the real store back, or later files see this fake
// daemon (whose features lack Antigravity named accounts, which disables that tile in `dialogs/Account.test.tsx`).
afterAll(() => {
  mock.module('../state.ts', () => realState)
})
const { ActivityScope, FooterActivity } = await import('../composer/ActivitySlot.tsx')
const { ComposerTray, peekHeight } = await import('./ComposerTray.tsx')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

/** Records the element tree and props, and delivers events to one element (no bubbling, as GPUIX focus events). */
function harness() {
  const texts = new Map<number, string>()
  const children = new Map<number, number[]>(), custom = new Map<number, Record<string, any>>(), styles = new Map<number, Record<string, unknown>>(), parent = new Map<number, number>()
  let rootId = 0
  const detach = (id: number) => { for (const list of children.values()) { const at = list.indexOf(id); if (at >= 0) list.splice(at, 1) } }
  const focused: number[] = []
  const renderer = {
    applyBatch(json: string) {
      const gone: number[] = []
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') { children.set(id, []); custom.set(id, {}) }
        else if (op === 'setCustomProp') custom.get(id)![a] = b
        else if (op === 'setText') texts.set(id, String(a))
        else if (op === 'setStyle') styles.set(id, a ?? {})
        else if (op === 'appendChild') { detach(a); children.get(id)!.push(a); parent.set(a, id) }
        else if (op === 'insertBefore') { detach(a); const list = children.get(id)!; const at = list.indexOf(b); list.splice(at < 0 ? list.length : at, 0, a); parent.set(a, id) }
        else if (op === 'removeChild') detach(a)
        else if (op === 'destroyElement') { detach(id); gone.push(id) }
        else if (op === 'setRoot') rootId = id
      }
      return gone
    },
    addLayoutObserver() { return 1 }, removeLayoutObserver() {},
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    focusElement: (id: number) => { focused.push(id) },
  }
  const root = createRoot(renderer)
  const walk = (id: number, out: number[] = []) => { out.push(id); for (const child of children.get(id) ?? []) walk(child, out); return out }
  const find = (testId: string) => walk(rootId).find(id => custom.get(id)?.testId === testId)!
  return {
    render: (node: React.ReactNode) => { flushSync(() => root.render(node)) },
    find,
    /** All text in the tree, joined. */
    text: () => walk(rootId).map(id => texts.get(id) ?? '').join(' '),
    /** Every test id in tree (paint) order. */
    testIds: () => walk(rootId).map(id => custom.get(id)?.testId).filter((id): id is string => typeof id === 'string'),
    /** The nearest ancestor of `id` (itself included) with a paint transform. */
    /** The nearest ancestor of `id` (itself included) whose paint transform animates opacity: a reveal, not a control's own press scale. */
    transformAbove: (id: number) => { for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) { const transform = custom.get(at)?.paintTransform; if (transform?.animate?.opacity !== undefined) return transform } return undefined },
    slideAbove: (id: number) => {
      for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) {
        const transform = custom.get(at)?.paintTransform
        if (transform?.animate?.translateY === 0 && transform.animate.opacity === undefined) return transform.initial.translateY
      }
    },
    props: (id: number) => custom.get(id) ?? {},
    style: (id: number) => styles.get(id) ?? {},
    /** Nearest ancestor (itself included) carrying an explicit opacity or paint-transform reveal. */
    revealOpacity: (id: number) => {
      for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) {
        const transform = custom.get(at)?.paintTransform
        if (transform?.animate?.opacity !== undefined) return transform.animate.opacity as number
        const opacity = styles.get(at)?.opacity
        if (typeof opacity === 'number') return opacity
      }
      return undefined
    },
    isDescendant: (child: number, ancestor: number) => {
      for (let at: number | undefined = child; at !== undefined; at = parent.get(at)) if (at === ancestor) return true
      return false
    },
    focused,
    fire: (id: number, eventType: string, extra: Record<string, unknown> = {}) => flushSync(() => handleGpuixEvent({ eventType, elementId: id, ...extra }, renderer)),
  }
}

const at = new Date().toISOString()
const working = { id: 'w1', title: 'Measure the tray', project_id: 'p', provider: { kind: 'claude-code', instance: 'default' }, status: 'running', permission_mode: 'supervised', created_at: at, updated_at: at, parent_thread_id: 'parent',
  subagent: { task_id: 'w1', root_thread_id: 'parent', parent_turn_id: 'turn', agent_type: 'Explore', status: 'running', started_at: at, completed_at: null, capabilities: { stop: true, background: true } } } as never

;(PATCHED_NATIVE ? test : test.skip)('Tab onto a row action reveals the actions; leaving the row hides them', () => {
  const h = harness()
  h.render(<ThemeProvider><ComposerTray data={{ threadId: 'parent', subagents: [working], tasks: [], helpers: [], queued: [] }} /></ThemeProvider>)
  const stop = h.find('subagent-stop-w1'), background = h.find('subagent-background-w1')
  expect(h.transformAbove(stop).animate.opacity).toBe(0)
  h.fire(stop, 'focus')
  expect(h.transformAbove(stop).animate.opacity).toBe(1)
  // Tab to the next action: its focus may arrive before the old one's blur.
  h.fire(background, 'focus'); h.fire(stop, 'blur')
  expect(h.transformAbove(stop).animate.opacity).toBe(1)
  h.fire(background, 'blur')
  expect(h.transformAbove(stop).animate.opacity).toBe(0)
})

test('each kind of row gets its own section, labelled only when it has rows, in a fixed order', () => {
  const h = harness()
  const task = { id: 't1', thread_id: 'parent', origin_turn_id: 'turn', started_seq: 1, updated_seq: 1, kind: 'process', status: 'running', title: 'bun test', backgrounded: true, stats: {}, capabilities: { stop: true }, started_at: at, updated_at: at } as never
  const queued = { id: 'q1', thread_id: 'parent', message: { parts: [{ type: 'text', text: 'Also check light mode' }] } } as never
  h.render(<ThemeProvider><ComposerTray data={{ threadId: 'parent', subagents: [working], tasks: [task], helpers: [], queued: [queued] }} /></ThemeProvider>)
  const labels = h.testIds().filter(id => id.startsWith('composer-tray-label-'))
  expect(labels).toEqual(['composer-tray-label-subagents', 'composer-tray-label-tasks', 'composer-tray-label-queued'])
  // Subagent rows come right after their label, tasks and queued rows after theirs.
  const ids = h.testIds()
  expect(ids.indexOf('subagent-open-w1')).toBeGreaterThan(ids.indexOf('composer-tray-label-subagents'))
  expect(ids.indexOf('subagent-open-w1')).toBeLessThan(ids.indexOf('composer-tray-label-tasks'))
  expect(ids.indexOf('queued-q1')).toBeGreaterThan(ids.indexOf('composer-tray-label-queued'))
})

test('a scrolling tray ends halfway down the row nearest seven and a half rows', () => {
  const label = (key: string, height: number) => ({ key: `label-${key}`, height })
  const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ key: `r${from + i}`, height: 28 }))
  // One section: a label, then rows; the edge cuts the row whose middle is nearest the target.
  expect(peekHeight([label('a', 29), ...rows(10)], 7 * 28 + 29 + 14)).toBe(29 + 7 * 28 + 14)
  // A later label never takes the cut: the half row after it does.
  expect(peekHeight([label('a', 29), ...rows(6), label('b', 35), ...rows(3, 6)], 7 * 28 + 29 + 14)).toBe(29 + 6 * 28 + 35 + 14)
})

const task = (id: string, extra: Record<string, unknown> = {}) => ({ id, thread_id: 'parent', origin_turn_id: 'turn', started_seq: 1, updated_seq: 1, kind: 'process', status: 'running', title: 'sleep 600', backgrounded: true, stats: {}, capabilities: { stop: true }, started_at: at, updated_at: at, ...extra }) as never

test('a background task the harness can stop gets a stop action named for it; one it cannot stop gets none', () => {
  const h = harness()
  h.render(<ThemeProvider><ComposerTray data={{ threadId: 'parent', subagents: [], tasks: [task('t1'), task('t2', { capabilities: { stop: false } })], helpers: [], queued: [] }} /></ThemeProvider>)
  const ids = h.testIds()
  expect(ids).toContain('runtime-task-stop-t1')
  expect(ids).not.toContain('runtime-task-stop-t2')
})

;(PATCHED_NATIVE ? test : test.skip)('a stopping task keeps its busy stop action showing without hover', () => {
  const h = harness()
  h.render(<ThemeProvider><ComposerTray data={{ threadId: 'parent', subagents: [], tasks: [task('t1'), task('t2', { status: 'stopping' })], helpers: [], queued: [] }} /></ThemeProvider>)
  expect(h.transformAbove(h.find('runtime-task-stop-t1')).animate.opacity).toBe(0)
  expect(h.transformAbove(h.find('runtime-task-stop-t2')).animate.opacity).toBe(1)
})

test('"Stop all" counts every row the tray can stop: subagents and background tasks', async () => {
  const { stoppableTasks } = await import('./Activity.tsx')
  expect(stoppableTasks([task('a'), task('b', { status: 'stopping' }), task('c', { capabilities: { stop: false } }), task('d', { status: 'completed' })]).map((t: { id: string }) => t.id)).toEqual(['a'])
  const h = harness()
  // One subagent and one task: two stoppable rows.
  h.render(<ThemeProvider><ComposerTray data={{ threadId: 'parent', subagents: [working], tasks: [task('t1')], helpers: [], queued: [] }} /></ThemeProvider>)
  expect(h.testIds()).toContain('subagents-stop-all')
  // A single stoppable row: its own action is enough.
  h.render(<ThemeProvider><ComposerTray data={{ threadId: 'parent', subagents: [], tasks: [task('t1'), task('t2', { status: 'stopping' })], helpers: [], queued: [] }} /></ThemeProvider>)
  expect(h.testIds()).not.toContain('subagents-stop-all')
})

const queuedItem = (id: string, text: string) => ({ id, thread_id: 'parent', message: { parts: [{ type: 'text', text }] } }) as never
const queueData = (queued: unknown[]) => ({ threadId: 'parent', subagents: [], tasks: [], helpers: [], queued }) as never
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 10))
/** Seed the store and the fake daemon with the same queue, as a loaded thread would. */
async function seedQueue(items: ReturnType<typeof queuedItem>[]) {
  const { patch } = await import('../composer/store.ts')
  serverQueue = [...items] as never
  patch({ queued: { parent: items } } as never)
}

test('queued controls reveal their tooltip on keyboard focus and keep the same button', () => {
  const threads = [{ id: 'parent', status: 'running', provider: { kind: 'codex' } }]
  const snapshot = { ...realState.getState(), threads: threads as never }
  const data = queueData([queuedItem('a', 'first'), queuedItem('b', 'second')])
  for (const action of ['move-up', 'edit', 'merge', 'pause', 'steer', 'remove']) {
    const h = harness()
    h.render(<realState.PaneProvider id="main" snapshot={snapshot}><ThemeProvider><ComposerTray data={data} /></ThemeProvider></realState.PaneProvider>)
    const id = `queued-${action}-b`
    const button = h.find(id)
    expect(button).toBeTruthy()
    expect(h.find('tooltip')).toBeFalsy()
    h.fire(button, 'focus')
    expect(h.find('tooltip')).toBeTruthy()
    expect(h.find(id)).toBe(button)
    h.fire(button, 'blur')
  }
})

test('Steer now follows the queued thread across turn and provider changes in a mixed tray', () => {
  const h = harness()
  const data = { threadId: 'parent', subagents: [], tasks: [task('t1')], helpers: [], queued: [queuedItem('a', 'one'), queuedItem('b', 'two')] }
  const render = (status: string, kind: string) => {
    const threads = [{ id: 'other', status: 'running', provider: { kind: 'codex' } }, { id: 'parent', status, provider: { kind } }]
    const snapshot = { ...realState.getState(), threads: threads as never }
    h.render(<realState.PaneProvider id="main" snapshot={snapshot}><ThemeProvider><ComposerTray data={data} /></ThemeProvider></realState.PaneProvider>)
    return h.testIds().filter(id => id.startsWith('queued-steer-'))
  }
  expect(render('running', 'codex')).toEqual(['queued-steer-a', 'queued-steer-b'])
  const row = h.find('queued-a')
  expect(render('awaiting-approval', 'codex')).toEqual([])
  expect(render('running', 'opencode')).toEqual([])
  expect(render('running', 'claude-code')).toEqual(['queued-steer-a', 'queued-steer-b'])
  expect(h.find('queued-a')).toBe(row)
})

test('queued row actions stay hidden at rest across single, attached and multi-row queues, and reveal labelled Steer on focus', () => {
  const h = harness()
  const paused = { id: 'c', thread_id: 'parent', paused: true, message: { parts: [{ type: 'text', text: 'third' }] } } as never
  const threads = [{ id: 'parent', status: 'running', provider: { kind: 'codex' } }]
  const snapshot = { ...realState.getState(), threads: threads as never }
  // Even a lone queued row hides its actions at rest, matching Background tasks and Subagents.
  h.render(<realState.PaneProvider id="main" snapshot={snapshot}><ThemeProvider><ComposerTray data={queueData([queuedItem('solo', 'only one')])} /></ThemeProvider></realState.PaneProvider>)
  expect(h.revealOpacity(h.find('queued-steer-solo'))).toBe(0)
  expect(h.revealOpacity(h.find('queued-edit-solo'))).toBe(0)
  h.fire(h.find('queued-steer-solo'), 'focus')
  expect(h.revealOpacity(h.find('queued-steer-solo'))).toBe(1)
  expect(h.revealOpacity(h.find('queued-edit-solo'))).toBe(1)
  h.fire(h.find('queued-steer-solo'), 'blur')
  expect(h.revealOpacity(h.find('queued-steer-solo'))).toBe(0)

  // Multi-row + paused queue: every row hides all actions at rest, and focus reveals them with Steer labelled on the right.
  const data = queueData([queuedItem('a', 'first'), queuedItem('b', 'second'), paused])
  h.render(<realState.PaneProvider id="main" snapshot={snapshot}><ThemeProvider><ComposerTray data={data} /></ThemeProvider></realState.PaneProvider>)
  for (const id of ['a', 'b']) {
    for (const action of ['move-up', 'move-down', 'edit', 'pause', 'remove', 'steer']) {
      expect(h.revealOpacity(h.find(`queued-${action}-${id}`))).toBe(0)
    }
  }
  const ids = h.testIds().filter(id => id.startsWith('queued-') && id.endsWith('-b'))
  expect(ids.indexOf('queued-pause-b')).toBeLessThan(ids.indexOf('queued-remove-b'))
  expect(ids.indexOf('queued-remove-b')).toBeLessThan(ids.indexOf('queued-steer-b'))
  expect(h.text()).toContain('Steer')
  const edit = h.find('queued-edit-b')
  h.fire(edit, 'focus')
  expect(h.revealOpacity(edit)).toBe(1)
  expect(h.revealOpacity(h.find('queued-steer-b'))).toBe(1)
  h.fire(edit, 'blur')
  expect(h.revealOpacity(edit)).toBe(0)
  expect(h.revealOpacity(h.find('queued-steer-b'))).toBe(0)
  // Paused rows omit Steer and keep the same hover reveal for the remaining actions.
  expect(h.testIds()).not.toContain('queued-steer-c')
  expect(h.revealOpacity(h.find('queued-edit-c'))).toBe(0)
})

test('only pure reorders slide, and exiting rows do not count toward move boundaries', () => {
  const h = harness()
  const a = queuedItem('a', 'first'), b = queuedItem('b', 'second'), c = queuedItem('c', 'third')
  const render = (queued: unknown[]) => h.render(<ThemeProvider><ComposerTray data={queueData(queued)} /></ThemeProvider>)
  render([a, b, c])
  render([b, a, c])
  expect(h.slideAbove(h.find('queued-b'))).toBe(28)
  expect(h.slideAbove(h.find('queued-a'))).toBe(-28)
  expect(h.slideAbove(h.find('queued-c'))).toBeUndefined()
  render([c, a, queuedItem('d', 'new')])
  expect(h.slideAbove(h.find('queued-c'))).toBeUndefined()
  expect(h.props(h.find('queued-move-up-c')).tabIndex).toBe(-1)
  expect(h.props(h.find('queued-move-down-d')).tabIndex).toBe(-1)
  expect(h.props(h.find('queued-move-down-a')).tabIndex).not.toBe(-1)
})

test('move actions are disabled at queue boundaries and hidden for a single message', () => {
  const h = harness()
  h.render(<ThemeProvider><ComposerTray data={queueData([queuedItem('q1', 'first'), queuedItem('q2', 'second'), queuedItem('q3', 'third')])} /></ThemeProvider>)
  expect(h.props(h.find('queued-move-up-q1')!).tabIndex).toBe(-1)
  expect(h.props(h.find('queued-move-down-q3')!).tabIndex).toBe(-1)
  expect(h.props(h.find('queued-move-down-q1')!).tabIndex).not.toBe(-1)
  expect(h.props(h.find('queued-move-up-q2')!).tabIndex).not.toBe(-1)
  expect(h.props(h.find('queued-move-down-q2')!).tabIndex).not.toBe(-1)
  // A single queued follow-up has nowhere to go.
  const solo = harness()
  solo.render(<ThemeProvider><ComposerTray data={queueData([queuedItem('only', 'alone')])} /></ThemeProvider>)
  expect(solo.find('queued-move-up-only')).toBeFalsy()
  expect(solo.find('queued-move-down-only')).toBeFalsy()
})

test('the move actions name the neighbor crossed, one position per press', async () => {
  moveCalls.length = 0
  const items = [queuedItem('q1', 'first'), queuedItem('q2', 'second'), queuedItem('q3', 'third')]
  await seedQueue(items)
  const h = harness()
  h.render(<ThemeProvider><ComposerTray data={queueData(items)} /></ThemeProvider>)
  h.fire(h.find('queued-move-up-q2')!, 'click')
  await tick()
  expect(moveCalls).toEqual([{ thread_id: 'parent', id: 'q2', anchor_id: 'q1' }])
  // The store now reads q2, q1, q3: moving q2 down crosses q1 again.
  h.render(<ThemeProvider><ComposerTray data={queueData([items[1], items[0], items[2]])} /></ThemeProvider>)
  h.fire(h.find('queued-move-down-q2')!, 'click')
  await tick()
  expect(moveCalls).toEqual([
    { thread_id: 'parent', id: 'q2', anchor_id: 'q1' },
    { thread_id: 'parent', id: 'q2', anchor_id: 'q1' },
  ])
})

test('Alt+Arrow moves from the row; a plain arrow does not; focus follows the moved row', async () => {
  moveCalls.length = 0
  const items = [queuedItem('q1', 'first'), queuedItem('q2', 'second'), queuedItem('q3', 'third')]
  await seedQueue(items)
  const h = harness()
  h.render(<ThemeProvider><ComposerTray data={queueData(items)} /></ThemeProvider>)
  const row = h.find('queued-q2')!
  h.fire(row, 'keyDown', { key: 'up' })
  await tick()
  expect(moveCalls).toEqual([])
  h.fire(row, 'keyDown', { key: 'up', modifiers: { alt: true } })
  await tick()
  expect(moveCalls).toEqual([{ thread_id: 'parent', id: 'q2', anchor_id: 'q1' }])
  // q2 is now first: its up action disables, so focus lands on its down action.
  const swapped = <ThemeProvider><ComposerTray data={queueData([items[1], items[0], items[2]])} /></ThemeProvider>
  h.render(swapped)
  h.render(swapped)
  await tick()
  expect(h.focused).toContain(h.find('queued-move-down-q2'))
})

;(PATCHED_NATIVE ? test : test.skip)('keyboard focus reveals the queued row actions, move buttons included', () => {
  const h = harness()
  h.render(<ThemeProvider><ComposerTray data={queueData([queuedItem('q1', 'first'), queuedItem('q2', 'second')])} /></ThemeProvider>)
  const up = h.find('queued-move-up-q2')!
  expect(h.transformAbove(up)?.animate.opacity).toBe(0)
  h.fire(up, 'focus')
  expect(h.transformAbove(up)?.animate.opacity).toBe(1)
})

test('Merge folds a follow-up into the previous one; the first row has none', async () => {
  mergeCalls.length = 0
  const items = [queuedItem('q1', 'first'), queuedItem('q2', 'second'), queuedItem('q3', 'third')]
  await seedQueue(items)
  const h = harness()
  h.render(<ThemeProvider><ComposerTray data={queueData(items)} /></ThemeProvider>)
  expect(h.testIds()).not.toContain('queued-merge-q1')
  h.fire(h.find('queued-merge-q2')!, 'click')
  await tick()
  expect(mergeCalls).toEqual([{ thread_id: 'parent', id: 'q2', into_id: 'q1' }])
})

test('an attachment an edit would move confirms the order before merging', async () => {
  mergeCalls.length = 0
  const first = queuedItem('q1', 'first')
  const second = { id: 'q2', thread_id: 'parent', message: { parts: [
    { type: 'attachment', asset_id: 'a1', name: 'shot.png', media_type: 'image/png', size: 3 },
    { type: 'text', text: 'second' },
  ] } } as never
  await seedQueue([first, second])
  const h = harness()
  h.render(<ThemeProvider><ComposerTray data={queueData([first, second])} /></ThemeProvider>)
  h.fire(h.find('queued-merge-q2')!, 'click')
  await tick()
  // Nothing merged yet: the confirmation names the order first.
  expect(mergeCalls).toEqual([])
  expect(h.testIds()).toContain('queued-merge-confirm-q2')
  h.fire(h.find('queued-merge-confirm-merge-q2')!, 'click')
  await tick()
  expect(mergeCalls).toEqual([{ thread_id: 'parent', id: 'q2', into_id: 'q1' }])
})

test('a paused queue names the pause in its label with one Resume, and no Resume when it runs', async () => {
  resumeCalls.length = 0
  const items = [queuedItem('q1', 'first')]
  await seedQueue(items)
  const h = harness()
  const hold = { thread_id: 'parent', turn_id: 'turn-stopped', reason: 'stopped' }
  h.render(<ThemeProvider><ComposerTray data={{ threadId: 'parent', subagents: [], tasks: [], helpers: [], queued: items, queuedHold: hold } as never} /></ThemeProvider>)
  expect(h.testIds()).toContain('queued-resume')
  h.fire(h.find('queued-resume')!, 'click')
  await tick()
  expect(resumeCalls).toEqual([{ thread_id: 'parent', turn_id: 'turn-stopped' }])
  const running = harness()
  running.render(<ThemeProvider><ComposerTray data={queueData(items)} /></ThemeProvider>)
  expect(running.testIds()).not.toContain('queued-resume')
})

const finishedSubagent = {
  id: 'd1', title: 'Finished research', project_id: 'p', provider: { kind: 'claude-code', instance: 'default' }, status: 'idle', permission_mode: 'supervised', created_at: at, updated_at: at, parent_thread_id: 'parent',
  subagent: { task_id: 'd1', root_thread_id: 'parent', parent_turn_id: 'turn', agent_type: 'Explore', status: 'completed', started_at: at, completed_at: at, capabilities: { stop: true, background: true } },
} as never

test('compact tray aligns Stop all inline on the far right of the Background tasks label without a header bar', async () => {
  stopCalls.length = 0
  const h = harness()
  const threadId = 'compact-tasks-only'
  h.render(
    <ThemeProvider>
      <ActivityScope enabled>
        <div testId="compact-root">
          <ComposerTray data={{ threadId, subagents: [], tasks: [task('t1', { thread_id: threadId }), task('t2', { thread_id: threadId })], helpers: [], queued: [] }} />
          <FooterActivity />
        </div>
      </ActivityScope>
    </ThemeProvider>,
  )
  const ids = h.testIds()
  const stopAll = h.find('subagents-stop-all')
  const tasksLabel = h.find('composer-tray-label-tasks')
  expect(ids).not.toContain('composer-tray-chevron')
  expect(ids.filter(id => id === 'subagents-stop-all')).toHaveLength(1)
  expect(h.isDescendant(stopAll, tasksLabel)).toBe(true)
  expect(h.isDescendant(stopAll, h.find('composer-tray-body'))).toBe(true)
  expect(h.style(tasksLabel)).toMatchObject({ display: 'flex', alignItems: 'center', justifyContent: 'space-between' })
  h.fire(stopAll, 'click')
  await tick()
  expect(stopCalls).toEqual([
    { thread_id: threadId, task_id: 't1' },
    { thread_id: threadId, task_id: 't2' },
  ])
})

test('compact tray with finished subagents aligns Stop all on Background tasks rather than Subagents', () => {
  const h = harness()
  const threadId = 'compact-finished-subagent-tasks'
  h.render(
    <ThemeProvider>
      <ActivityScope enabled>
        <div testId="compact-root">
          <ComposerTray data={{ threadId, subagents: [finishedSubagent], tasks: [task('t1', { thread_id: threadId }), task('t2', { thread_id: threadId })], helpers: [], queued: [] }} />
          <FooterActivity />
        </div>
      </ActivityScope>
    </ThemeProvider>,
  )
  const stopAll = h.find('subagents-stop-all')
  expect(h.isDescendant(stopAll, h.find('composer-tray-label-tasks'))).toBe(true)
  expect(h.isDescendant(stopAll, h.find('composer-tray-label-subagents'))).toBe(false)
})

test('compact tray with a working subagent aligns Stop all on the Subagents label', () => {
  const h = harness()
  const threadId = 'compact-working-subagent-task'
  h.render(
    <ThemeProvider>
      <ActivityScope enabled>
        <div testId="compact-root">
          <ComposerTray data={{ threadId, subagents: [working], tasks: [task('t1', { thread_id: threadId })], helpers: [], queued: [] }} />
          <FooterActivity />
        </div>
      </ActivityScope>
    </ThemeProvider>,
  )
  const stopAll = h.find('subagents-stop-all')
  expect(h.isDescendant(stopAll, h.find('composer-tray-label-subagents'))).toBe(true)
  expect(h.isDescendant(stopAll, h.find('composer-tray-label-tasks'))).toBe(false)
  expect(h.isDescendant(stopAll, h.find('composer-tray-body'))).toBe(true)
})

test('non-compact tray keeps Stop all in the header above the body', () => {
  const h = harness()
  const threadId = 'non-compact-header'
  h.render(
    <ThemeProvider>
      <ComposerTray data={{ threadId, subagents: [], tasks: [task('t1', { thread_id: threadId }), task('t2', { thread_id: threadId })], helpers: [], queued: [] }} />
    </ThemeProvider>,
  )
  const ids = h.testIds()
  const stopAll = h.find('subagents-stop-all')
  expect(ids.filter(id => id === 'subagents-stop-all')).toHaveLength(1)
  expect(ids).toContain('composer-tray-chevron')
  expect(h.isDescendant(stopAll, h.find('composer-tray-label-tasks'))).toBe(false)
  expect(h.isDescendant(stopAll, h.find('composer-tray-body'))).toBe(false)
})

test('toggling closed via FooterActivity unmounts the tray body and Stop all together in compact mode', () => {
  const h = harness()
  const threadId = 'compact-toggle-close'
  h.render(
    <ThemeProvider>
      <ActivityScope enabled>
        <div testId="compact-root">
          <ComposerTray data={{ threadId, subagents: [], tasks: [task('t1', { thread_id: threadId }), task('t2', { thread_id: threadId })], helpers: [], queued: [] }} />
          <FooterActivity />
        </div>
      </ActivityScope>
    </ThemeProvider>,
  )
  expect(h.testIds()).toContain('composer-tray-body')
  expect(h.testIds()).toContain('subagents-stop-all')
  h.fire(h.find('composer-tray-toggle'), 'keyDown', { key: 'enter' })
  expect(h.testIds()).not.toContain('composer-tray-body')
  expect(h.testIds()).not.toContain('subagents-stop-all')
})

test('Pause holds one follow-up, labels it, and Resume releases it', async () => {
  pauseCalls.length = 0
  const items = [queuedItem('q1', 'first'), queuedItem('q2', 'second')]
  await seedQueue(items)
  const h = harness()
  h.render(<ThemeProvider><ComposerTray data={queueData(items)} /></ThemeProvider>)
  h.fire(h.find('queued-pause-q2')!, 'click')
  await tick()
  expect(pauseCalls).toEqual([{ thread_id: 'parent', id: 'q2', paused: true }])
  // The paused row stays in place with its label and a Resume control;
  // its neighbor keeps its own Pause.
  const paused = { ...(items[1] as object), paused: true }
  const again = harness()
  again.render(<ThemeProvider><ComposerTray data={queueData([items[0], paused])} /></ThemeProvider>)
  expect(again.testIds()).toContain('queued-pause-q2')
  expect(again.testIds()).toContain('queued-pause-q1')
  again.fire(again.find('queued-pause-q2')!, 'click')
  await tick()
  expect(pauseCalls[1]).toEqual({ thread_id: 'parent', id: 'q2', paused: false })
})

test('a Pal chat offers no Steer, and a queued row says why only when it has to wait', async () => {
  const { getState, set } = await import('../state.ts')
  const { getPals, setPalsState } = await import('../pals/store.ts')
  const before = { pals: getPals().pals, threads: getState().threads }
  setPalsState({ pals: [{ id: 'pal', profile: { name: 'Vega' }, canonical_thread_id: 'parent', thread_ids: ['parent'] }] as never })
  const show = (status: string, kind: string) => {
    set({ threads: [{ id: 'parent', status, provider: { kind, instance: 'default' } }] as never })
    const h = harness()
    h.render(<ThemeProvider><ComposerTray data={queueData([queuedItem('q1', 'one more thing')])} /></ThemeProvider>)
    return { text: h.text(), ids: h.testIds() }
  }
  try {
    const joining = show('running', 'claude-code')
    expect(joining.ids).not.toContain('queued-steer-q1')
    expect(joining.text).not.toContain('reads this')
    expect(joining.ids).toContain('queued-edit-q1')
    expect(joining.ids).toContain('queued-remove-q1')
    expect(show('running', 'opencode').text).toContain('Vega reads this next')
    expect(show('awaiting-approval', 'claude-code').text).toContain('Answer above and Vega reads this')
  } finally {
    setPalsState({ pals: before.pals })
    set({ threads: before.threads })
  }
})
