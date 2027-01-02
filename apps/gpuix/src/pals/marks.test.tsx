import { expect, spyOn, test } from 'bun:test'
import * as composer from '../composer/store.ts'
import type { Pal } from '../../../../packages/koko-client/src/types.ts'
import { harness } from '../dialogs/gpuixHarness.tsx'
import { getNav, setNav } from '../nav/store.ts'
import { closePaneState, createPane, getPaneState, getState, selectedApproval, PaneProvider, set, setPane } from '../state.ts'
import * as remote from './transfer/remote.ts'
import { pendingVisualAnswer } from '../requests/VisualAnswer.tsx'
import { ThreadRequests } from '../transcript/Requests.tsx'
import { ThreadPage } from '../ThreadPage.tsx'
import { ThemeProvider } from '../ui.tsx'
import { getPals, setPalsState, useTaggedThreads } from './store.ts'
import { PalDeskStrip } from './PalDeskStrip.tsx'
import { TaggedRows } from './TaggedRows.tsx'
import { PalSectionMark, usePalsMark } from './marks.tsx'

const pal = (id: string, patch: Partial<Pal> = {}): Pal => ({
  id,
  status: 'active',
  canonical_thread_id: `thread-${id}`,
  thread_ids: [`thread-${id}`],
  ...patch,
} as Pal)

function Probe({ pals }: { pals: Pal[] }) {
  const mark = usePalsMark(pals)
  return <div testId="probe" aria-label={mark}><PalSectionMark mark={mark} /></div>
}

test('the folded Pals summary keeps the row priority and leaves paused out', () => {
  const h = harness()
  const navBefore = getNav()
  const threadsBefore = getState().threads
  const pals = [pal('milo', { status: 'error' }), pal('scout'), pal('juno', { status: 'paused' })]
  const mark = () => h.props(h.find('probe')!)['aria-label']
  try {
    set({ threads: [] })
    setNav({ pending: {}, activity: {}, unread: { 'thread-scout': true } })
    h.render(<ThemeProvider><Probe pals={pals} /></ThemeProvider>)
    // A problem beats unread and paused, and the glyph carries its words.
    expect(mark()).toBe('error')
    expect(h.props(h.find('pals-collapsed-mark')!)['aria-label']).toBe('Needs attention')
    // Waiting beats the problem.
    setNav({ pending: { 'thread-scout': { child: 'approval' } } })
    h.render(<ThemeProvider><Probe pals={pals} /></ThemeProvider>)
    expect(mark()).toBe('waiting')
    // Paused alone asks for nothing, so the folded header stays quiet.
    setNav({ pending: {}, unread: {} })
    h.render(<ThemeProvider><Probe pals={[pal('juno', { status: 'paused' })]} /></ThemeProvider>)
    expect(mark()).toBe('none')
    expect(h.find('pals-collapsed-mark')).toBeUndefined()
  } finally {
    h.close()
    set({ threads: threadsBefore })
    setNav({ pending: navBefore.pending, activity: navBefore.activity, unread: navBefore.unread })
  }
})

test('restoring a consultation opens the existing direct chat in the same pane', () => {
  const h = harness()
  const pane = 'restored-pal'
  const before = getState()
  const pals = getPals().pals
  const writer = pal('writer', { thread_ids: ['thread-writer', 'internal'], consultation_thread_ids: ['internal'] })
  try {
    createPane(pane)
    setPane(pane, { selectedId: 'internal' })
    set({ threads: [{ id: 'thread-writer', status: 'idle' }] as typeof before.threads })
    setPalsState({ pals: [writer] })
    h.render(<ThemeProvider><PaneProvider id={pane}><ThreadPage selectedId="internal" /></PaneProvider></ThemeProvider>)
    expect(h.find('opening-pal-chat')).toBeDefined()
    expect(getPaneState(pane).selectedId).toBe('thread-writer')
    expect(getState().selectedId).toBe(before.selectedId)
  } finally {
    h.close()
    closePaneState(pane)
    set({ threads: before.threads })
    setPalsState({ pals })
  }
})

test('the source composer identifies the asking Pal across blocking and async questions', () => {
  const h = harness()
  const pane = 'pal-question'
  const target = spyOn(composer, 'loadTarget').mockResolvedValue(undefined)
  try {
    createPane(pane)
    const open = getPaneState(pane).open
    const block = { kind: 'pal_consultation', consultationId: 'first', laneThreadId: 'worker', palName: 'Writing partner' }
    const question = { id: 'q', thread_id: 'worker', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Which tone?', options: [{ label: 'Warm' }] }] } }
    const render = () => h.render(<ThemeProvider><PaneProvider id={pane} snapshot={getPaneState(pane)}><ThreadRequests /></PaneProvider></ThemeProvider>)
    setPane(pane, { selectedId: 'source', open: { ...open, blocks: [block] as typeof open.blocks, pendingApprovals: [question] as typeof open.pendingApprovals } })
    render()
    expect(h.text()).toContain('Writing partner asked a question')
    expect(h.text()).toContain('Which tone?')
    setPane(pane, { open: { ...getPaneState(pane).open, pendingApprovals: [], pendingQuestions: [{ id: 'pal:first:q', questions: [{ title: 'Which title?', options: [] }] }] } })
    render()
    expect(h.text()).toContain('Writing partner asked a question')
    expect(h.text()).toContain('Which title?')
    expect(getPaneState(pane).selectedId).toBe('source')
  } finally {
    target.mockRestore()
    h.close()
    closePaneState(pane)
  }
})

test('tagged replies share one Pal desk, group by source and clear independently', () => {
  const h = harness()
  const before = getPals().consultations
  const writer = pal('writer', { consultation_thread_ids: ['internal'] })
  const row = { pal_id: writer.id, thread_id: 'source', title: 'Care roles', source_message_id: 'msg', source_seq: 8,
    consultation_id: 'first', queued: false, tool: { name: 'grep', summary: 'grep', id: 'tool' } }
  const queued = { ...row, consultation_id: 'second', queued: true }
  const other = { ...row, consultation_id: 'other', thread_id: 'notes', title: 'Release notes' }
  const unrelated = { ...row, pal_id: 'scout', consultation_id: 'unrelated' }
  function Desk() {
    const groups = useTaggedThreads(writer.id)
    return <ThemeProvider><div><Probe pals={[writer]} /><PalDeskStrip pal={writer} /><TaggedRows groups={groups} /></div></ThemeProvider>
  }
  try {
    setPalsState({ consultations: [row, queued, unrelated] })
    h.render(<Desk />)
    expect(h.props(h.find('probe')!)['aria-label']).toBe('working')
    expect(h.find('pal-desk-pill')).toBeUndefined()
    const strip = h.textOf(h.find('pal-desk-list')!)
    expect(strip.match(/Care roles/g)).toHaveLength(1)
    expect(strip).toContain('Searching files')
    expect(strip).toContain('Queued')
    expect(h.find('pal-tag-stop:second')).toBeDefined()
    expect(h.find('pal-tag-stop:unrelated')).toBeUndefined()
    setPalsState({ consultations: [{ ...row, pending_request: 'question' }, queued] })
    h.render(<Desk />)
    expect(h.props(h.find('probe')!)['aria-label']).toBe('waiting')
    expect(h.text()).toContain('Waiting for your answer')
    setPalsState({ consultations: [row, other] })
    h.render(<Desk />)
    expect(h.text()).toContain('Working in 2 threads')
    expect(h.textOf(h.find('pal-desk-list')!)).toContain('Release notes')
    setPalsState({ consultations: [other] })
    h.render(<Desk />)
    expect(h.find('pal-tag-open:first')).toBeUndefined()
    expect(h.find('pal-tag-open:other')).toBeDefined()
    setPalsState({ consultations: [] })
    h.render(<Desk />)
    expect(h.find('pal-desk-strip')).toBeUndefined()
    expect(h.props(h.find('probe')!)['aria-label']).toBe('none')
  } finally {
    h.close()
    setPalsState({ consultations: before })
  }
})

test('a restored internal snapshot redirects before the Pal list arrives', () => {
  const h = harness()
  const pane = 'cold-pal'
  const pals = getPals().pals
  const calls: unknown[] = []
  const client = spyOn(remote, 'clientOfComputer').mockReturnValue({
    call: (...args: unknown[]) => { calls.push(args); return new Promise(() => {}) },
  } as unknown as ReturnType<typeof remote.clientOfComputer>)
  try {
    createPane(pane)
    setPalsState({ pals: [] })
    const open = getPaneState(pane).open
    setPane(pane, { selectedId: 'internal', open: { ...open, loaded: true, consultationPalId: 'writer',
      thread: { id: 'internal', status: 'idle' } as typeof open.thread } })
    h.render(<ThemeProvider><PaneProvider id={pane}><ThreadPage selectedId="internal" /></PaneProvider></ThemeProvider>)
    expect(h.find('opening-pal-chat')).toBeDefined()
    expect(calls).toEqual([['pals.open', { pal_id: 'writer' }]])
  } finally {
    h.close()
    client.mockRestore()
    closePaneState(pane)
    setPalsState({ pals })
  }
})

test('the selected request and keyboard target follow the queue in the source pane', () => {
  const h = harness()
  const pane = 'switch-pal'
  const target = spyOn(composer, 'loadTarget').mockResolvedValue(undefined)
  const load = spyOn(composer, 'loadQueue').mockResolvedValue(undefined)
  try {
    createPane(pane)
    const open = getPaneState(pane).open
    const blocks = ['Writer', 'Planner'].map(name => ({ kind: 'pal_consultation', consultationId: name, laneThreadId: name, palName: name }))
    const pendingApprovals = ['Writer', 'Planner'].map(name => ({ id: name, thread_id: name, tool_name: 'AskUserQuestion',
      input: { questions: [{ question: name + ' asks', options: [{ label: 'Yes' }] }] } }))
    setPane(pane, { selectedId: 'source', open: { ...open, blocks: blocks as typeof open.blocks,
      pendingApprovals: pendingApprovals as typeof open.pendingApprovals,
      pendingQuestions: [{ id: 'pal:Writer:q', questions: [{ title: 'Follow up?', options: [] }] }] } })
    const render = () => h.render(<ThemeProvider><PaneProvider id={pane}><ThreadRequests /></PaneProvider></ThemeProvider>)
    render()
    expect(h.text()).toContain('Writer asks')
    h.fire(h.find('request-next')!, { eventType: 'click' })
    render()
    expect(h.text()).toContain('Planner asks')
    expect(selectedApproval(getPaneState(pane))?.id).toBe('Planner')
    h.fire(h.find('request-next')!, { eventType: 'click' })
    render()
    expect(h.text()).toContain('Follow up?')
    expect(selectedApproval(getPaneState(pane))).toBeNull()
    h.fire(h.find('request-prev')!, { eventType: 'click' })
    expect(selectedApproval(getPaneState(pane))?.id).toBe('Planner')
    setPane(pane, { open: { ...getPaneState(pane).open, pendingApprovals: getPaneState(pane).open.pendingApprovals.slice(0, 1) } })
    expect(selectedApproval(getPaneState(pane))?.id).toBe('Writer')
  } finally {
    h.close()
    load.mockRestore()
    target.mockRestore()
    closePaneState(pane)
  }
})

test('plain composer text never answers a tagged visual, regardless of arrival order', () => {
  const pane = getState()
  const visual = (id: string) => ({ id, thread_id: id, tool_name: 'koko_visual_answer', input: { title: 'Pick', visual_id: id } })
  const read = (...ids: string[]) => pendingVisualAnswer('source', { ...pane, selectedRequestId: undefined, open: { ...pane.open,
    thread: { id: 'source' } as typeof pane.open.thread, pendingQuestions: [], pendingApprovals: ids.map(visual) as typeof pane.open.pendingApprovals } })
  expect(read('source')?.id).toBe('source')
  expect(read('writer')).toBeNull()
  expect(read('writer', 'planner')).toBeNull()
  expect(read('planner', 'writer')).toBeNull()
  expect(read('source', 'writer')).toBeNull()
})

test('waiting on another computer does not mark a local Pal with the same ID', () => {
  const h = harness()
  const writer = pal('shared')
  try {
    remote.setMachinePals('remote', [writer], [{ pal_id: writer.id, thread_id: 'source', title: 'Notes', source_message_id: 'msg',
      source_seq: 2, consultation_id: 'one', queued: false, pending_request: 'question' }])
    h.render(<ThemeProvider><Probe pals={[writer]} /></ThemeProvider>)
    expect(h.props(h.find('probe')!)['aria-label']).toBe('waiting')
    h.render(<ThemeProvider><Probe pals={[pal('shared')]} /></ThemeProvider>)
    expect(h.props(h.find('probe')!)['aria-label']).toBe('none')
  } finally {
    h.close()
    remote.setMachinePals('remote', null)
  }
})
