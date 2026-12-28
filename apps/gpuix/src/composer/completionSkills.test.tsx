// The `/` and `$` lists read the chat's own machine, rank skills with commands, and offer other machines' skills (#368).
import { afterAll, expect, mock, test } from 'bun:test'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { useState } from 'react'
import type { SkillInfo, SkillsCopyParams, SkillsNetworkView } from '../../../../packages/koko-client/src/types.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)

// ---- the machines the composer can reach ----

/** `skills.list` answers per (machine, project id); anything else is an unknown project (the "Account … is unavailable" failure). */
const catalogs = new Map<string, SkillInfo[]>()
const lookups: Array<{ method: string; params: any }> = []
let pendingApps: Promise<{ skills: SkillInfo[] }> | undefined
const listed: Array<{ machine: string | undefined; project_id: string; instance?: string }> = []
const cleared: string[] = []
/** `skills.read` calls, answered when the test calls `landRead` (#857). */
const reads: any[] = []
let landRead: (read: { content: string; truncated?: boolean }) => void = () => {}
const folderListings: Record<string, { name: string; path: string; kind: string }[]> = {
  '': [
    { name: 'docs', path: 'docs', kind: 'directory' },
    { name: 'src', path: 'src', kind: 'directory' },
    { name: 'README.md', path: 'README.md', kind: 'file' },
  ],
  docs: [{ name: 'My Notes (draft)', path: 'docs/My Notes (draft)', kind: 'directory' }],
  'docs/My Notes (draft)': [],
}
function machineClient(machine: string | undefined) {
  return {
    status: 'open',
    clearSkillsCache: () => { cleared.push(machine ?? 'local') },
    call: async (method: string, params: any) => {
      lookups.push({ method, params })
      if (method === 'skills.list') {
        if (!params.skills_only && pendingApps) return pendingApps
        listed.push({ machine, project_id: params.project_id, instance: params.instance })
        const skills = catalogs.get(`${machine ?? 'local'}:${params.project_id}`)
        if (!skills) throw new Error(`Account ${params.instance} is unavailable`)
        return { skills }
      }
      if (method === 'skills.read') {
        reads.push(params)
        const read = await new Promise<{ content: string; truncated?: boolean }>((resolve) => { landRead = resolve })
        return { read: { binary: false, truncated: false, size: read.content.length, ...read } }
      }
      if (method === 'files.search') return { files: [], folders: ['docs/My Notes (draft)'] }
      if (method === 'files.list') return { entries: folderListings[params.path] ?? [] }
      return { threads: [], results: [] }
    },
  }
}
const realState = { ...(await import('../state.ts')) }
mock.module('../state.ts', () => ({
  ...realState,
  // `projectClient(id, machine)`: the machine named wins; without one a merged row resolves to its owner (the Mac here).
  projectClient: (_id: string, machineId?: string) => machineClient(machineId === 'mac' ? undefined : machineId ?? undefined),
  threadClient: (_id: string, machineId?: string) => machineClient(machineId),
}))

let view: SkillsNetworkView | null = null
const copies: Array<{ params: SkillsCopyParams; land: () => void }> = []
const realSkills = { ...(await import('../skills/store.ts')) }
mock.module('../skills/store.ts', () => ({
  ...realSkills,
  getSkillsView: () => view,
  subscribeSkills: () => () => {},
  watchSkills: () => false,
  refreshSkills: async () => {},
  // The copy resolves when the test lands it (a queued copy's outbox wait is `copyHere.ts`'s and needs a machine set).
  copySkill: (params: SkillsCopyParams) => new Promise((resolve) => {
    copies.push({ params, land: () => resolve({ source: 'mac', name: params.name, hash: 'h', files: 1, bytes: 1, targets: [{ machine_id: 'fedora', name: params.name, state: 'done' }] }) })
  }),
}))
const { useCompletion } = await import('./Completion.tsx')
const { ThemeProvider } = await import('../ui.tsx')

afterAll(() => {
  mock.module('../state.ts', () => realState)
  mock.module('../skills/store.ts', () => realSkills)
})

// ---- a renderer that keeps the text of each row ----

function harness() {
  const props = new Map<number, Record<string, any>>()
  const children = new Map<number, number[]>()
  const texts = new Map<number, string>()
  const drop = (id: number) => { props.delete(id); texts.delete(id); for (const child of children.get(id) ?? []) drop(child); children.delete(id) }
  const renderer = {
    applyBatch(json: string) {
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') { props.set(id, {}); children.set(id, []) }
        else if (op === 'setCustomProp' || op === 'setProp') props.get(id) && (props.get(id)![a] = b)
        else if (op === 'setText' || op === 'createText' || op === 'createTextNode') texts.set(id, typeof a === 'string' ? a : String(b ?? ''))
        else if (op === 'appendChild' || op === 'insertBefore') { for (const list of children.values()) { const at = list.indexOf(a); if (at >= 0) list.splice(at, 1) } if (!children.has(id)) children.set(id, []); children.get(id)!.push(a) }
        else if (op === 'removeChild') drop(a)
        else if (op === 'destroyElement' || op === 'removeElement') drop(id)
      }
      return []
    },
    setText(id: number, text: string) { texts.set(id, text) },
    setWindowKeyEvents() {}, setWindowSelectionChange() {}, registerFont() {},
    getWindowSize: () => ({ width: 1200, height: 800 }),
    addLayoutObserver() { return 1 }, removeLayoutObserver() {}, isLayoutObserverActive() { return false },
  }
  const root = createRoot(renderer)
  const idOf = (testId: string) => [...props.entries()].filter(([, p]) => p.testId === testId).at(-1)?.[0]
  const textUnder = (id: number): string => (texts.get(id) ?? '') + (children.get(id) ?? []).map(textUnder).join(' ')
  const text = (testId: string) => { const id = idOf(testId); return id === undefined ? '' : textUnder(id).replace(/\s+/g, ' ').trim() }
  const rows = () => { const out: string[] = []; for (let i = 0; idOf(`completion-${i}`) !== undefined; i++) out.push(text(`completion-${i}`)); return out }
  return { root, rows, has: (testId: string) => idOf(testId) !== undefined, render: (node: React.ReactNode) => flushSync(() => root.render(<ThemeProvider>{node}</ThemeProvider>)) }
}

const skill = (name: string, description = ''): SkillInfo => ({ name, description, path: `/skills/${name}`, scope: 'user', enabled: true } as SkillInfo)
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)) }
let api: { text: string; setText: (text: string) => void; onKey: (key: string, shift: boolean) => boolean; buildParts: () => unknown[]; inserting: boolean } | null = null

function Probe({ initial, machine, instance = 'default', commands = [], projectId = 'row-1' }: { initial: string; machine?: { id: string; projectId?: string }; instance?: string; commands?: any[]; projectId?: string | null }) {
  const [text, setText] = useState(initial)
  const completion = useCompletion({ draftKey: `skills:${initial}:${machine?.id}:${projectId}`, text, setText, attachments: [], commands, ...(projectId ? { projectId } : {}), ...(machine ? { machine } : {}), provider: { kind: 'claude-code', instance } })
  api = { text, setText, onKey: completion.onKey, buildParts: completion.buildParts, inserting: completion.insertingSkillText }
  return <div testId="probe">{completion.menu(600)}</div>
}

test('a new chat whose machine chip names another machine lists that machine\'s skills, with its own project id', async () => {
  catalogs.set('local:row-1', [skill('hairline-create')])
  catalogs.set('fedora:fed-7', [skill('mattpocock-skills:grilling', 'Grill the user')])
  const h = harness()
  // The account exists only on fedora: asking the Mac (the merged row's owner) fails and the list would be empty.
  h.render(<Probe initial="/gri" machine={{ id: 'fedora', projectId: 'fed-7' }} instance="fedora-only" />)
  await settle()
  h.render(<Probe initial="/gri" machine={{ id: 'fedora', projectId: 'fed-7' }} instance="fedora-only" />)
  expect(listed.at(-1)).toEqual({ machine: 'fedora', project_id: 'fed-7', instance: 'fedora-only' })
  expect(h.rows()[0]).toContain('Mattpocock Skills: Grilling')
  // Back to the Mac on the chip: the list is read again from there.
  flushSync(() => api!.setText('/hai'))
  h.render(<Probe initial="/gri" machine={{ id: 'mac' }} />)
  await settle()
  h.render(<Probe initial="/gri" machine={{ id: 'mac' }} />)
  expect(listed.at(-1)).toEqual({ machine: undefined, project_id: 'row-1', instance: 'default' })
  expect(h.rows()[0]).toContain('Hairline Create')
  h.root.unmount()
})

test('a pending @ app lookup cannot hold up $cicd, overwrite its matches or restart discovery per letter', async () => {
  const h = harness()
  const view = <Probe initial="@plugin:app" />
  catalogs.set('local:row-1', [skill('toco-staging-cicd'), { ...skill('cicd-disabled'), enabled: false }])
  let finish!: (value: { skills: SkillInfo[] }) => void
  pendingApps = new Promise(resolve => { finish = resolve })
  lookups.length = 0
  try {
    h.render(view)
    await settle()
    flushSync(() => api!.setText('$ci'))
    await settle()
    flushSync(() => api!.setText('$cicd'))
    await settle()
    expect(h.rows()).toHaveLength(1)
    expect(h.rows()[0]).toContain('Toco Staging Cicd')
    expect(lookups.filter(x => x.method === 'skills.list').map(x => [x.params.skills_only, x.params.include_other_agents])).toEqual([[false, false], [true, true]])
    finish({ skills: [] })
    await settle()
    expect(h.rows()[0]).toContain('Toco Staging Cicd')
  } finally {
    pendingApps = undefined
    h.root.unmount()
  }
})

test('a folder picker lists the directory without searching unrelated sources', async () => {
  const h = harness()
  lookups.length = 0
  h.render(<Probe initial="@folder:docs" />)
  await settle()
  expect(lookups.map(x => x.method)).toEqual(['files.list'])
  h.root.unmount()
})

// A free chat has no project; its machine lists the agent's own and plugin skills under the free-chat id.
test('a new free chat lists its machine\'s skills under the free-chat project id, on the machine the chip names', async () => {
  const FREE = '00000000-0000-0000-0000-000000000001'
  catalogs.set(`local:${FREE}`, [skill('interfaces:better-ui', 'Polish surfaces')])
  catalogs.set(`fedora:${FREE}`, [skill('interfaces:better-layout', 'Group and align')])
  const h = harness()
  // The chip on the machine the user is at.
  h.render(<Probe initial="/inter" machine={{ id: 'mac' }} projectId={null} />)
  await settle()
  h.render(<Probe initial="/inter" machine={{ id: 'mac' }} projectId={null} />)
  expect(listed.at(-1)).toEqual({ machine: undefined, project_id: FREE, instance: 'default' })
  expect(h.rows()[0]).toContain('Interfaces: Better Ui')
  // The chip on another machine: its own client is asked.
  h.render(<Probe initial="/inter" machine={{ id: 'fedora' }} projectId={null} />)
  await settle()
  h.render(<Probe initial="/inter" machine={{ id: 'fedora' }} projectId={null} />)
  expect(listed.at(-1)).toEqual({ machine: 'fedora', project_id: FREE, instance: 'default' })
  expect(h.rows()[0]).toContain('Interfaces: Better Layout')
  h.root.unmount()
})

test('a skill whose name starts with the query ranks above commands that only match letters strewn through their description', async () => {
  catalogs.set('local:row-1', [skill('hairline-create', 'Draw one figure')])
  const commands = [
    { name: 'emil-surfaces', hint: 'How a surface has an air of layered light', icon: '', run: () => {} },
    { name: 'environment', hint: 'Show the agent harness and its real limits', icon: '', run: () => {} },
  ]
  const h = harness()
  h.render(<Probe initial="/hairl" commands={commands} />)
  await settle()
  h.render(<Probe initial="/hairl" commands={commands} />)
  const rows = h.rows()
  expect(rows[0]).toContain('Hairline Create')
  // Scattered letters count on names only, so neither command is listed at all.
  expect(rows.some((row) => row.includes('Emil Surfaces') || row.includes('Environment'))).toBe(false)
  h.root.unmount()
})

test('Copy here inserts nothing until the copy lands, then clears the target\'s skill cache and inserts the skill', async () => {
  catalogs.set('fedora:fed-7', [])
  view = {
    machines: [
      { id: 'mac', name: 'Mac', is_self: true, state: 'reported', os: 'macos', homes: [] },
      { id: 'fedora', name: 'fedora', is_self: false, state: 'reported', os: 'linux', homes: [] },
    ],
    skills: [{ name: 'hairline-create', machines: [{ machine_id: 'mac', copies: [{ home: 'claude', path: '/x', hash: 'h1', size: 1, files: 1 }] }], versions: ['h1'], differs: false }],
  } as SkillsNetworkView
  const h = harness()
  const at = { id: 'fedora', projectId: 'fed-7' }
  h.render(<Probe initial="/hairl" machine={at} />)
  await settle()
  h.render(<Probe initial="/hairl" machine={at} />)
  expect(h.rows().at(-1)).toContain('Copy here')
  flushSync(() => api!.onKey('enter', false))
  await settle()
  h.render(<Probe initial="/hairl" machine={at} />)
  // The copy goes from the Mac to fedora, into a home Claude Code reads; the draft is untouched and the row says so.
  expect(copies.at(-1)!.params).toEqual({ name: 'hairline-create', to: [{ machine: 'fedora', homes: ['claude'] }] })
  expect(api!.text).toBe('/hairl')
  expect(h.has('completion-copying')).toBe(true)
  // It lands: fedora now lists it, and its cache is cleared so the list is read again rather than served from the 60 s cache.
  catalogs.set('fedora:fed-7', [skill('hairline-create')])
  view = { ...view!, skills: [{ ...view!.skills[0]!, machines: [...view!.skills[0]!.machines, { machine_id: 'fedora', copies: [] }] }] }
  copies.at(-1)!.land()
  await settle()
  h.render(<Probe initial="/hairl" machine={at} />)
  await settle()
  expect(cleared).toContain('fedora')
  expect(api!.text).toBe('$hairline-create ')
  h.root.unmount()
  view = null
})

// KYB-12: an ACP agent's `$name` commands (its `available_commands_update`) are skills of its own, as in T3 Code.
test('an ACP agent\'s $ commands are listed with its skills and picked as a skill the driver sends back as $name', async () => {
  const { emptyThreadState } = await import('../../../../packages/koko-client/src/transcript.ts')
  const at = '2026-11-29T00:00:00Z'
  const thread = { id: 'acp-chat', title: 'ACP chat', project_id: 'row-1', provider: { kind: 'acp', instance: 'goose' }, status: 'idle', permission_mode: 'supervised', created_at: at, updated_at: at } as any
  const providerCommands = [{ name: '$review', description: 'Review the diff' }, { name: 'plan', description: 'Plan the work' }]
  realState.set({ threads: [thread], open: { ...emptyThreadState(), loaded: true, thread, providerCommands } } as any)
  catalogs.set('local:row-1', [skill('hairline-create')])
  function AcpProbe() {
    const [text, setText] = useState('$rev')
    const completion = useCompletion({ draftKey: 'acp-skills', text, setText, attachments: [], commands: [], projectId: 'row-1', provider: thread.provider, currentThreadId: thread.id })
    api = { text, setText, onKey: completion.onKey, buildParts: completion.buildParts, inserting: completion.insertingSkillText }
    parts = completion.buildParts
    return <div testId="probe">{completion.menu(600)}</div>
  }
  let parts: () => unknown[] = () => []
  const h = harness()
  h.render(<AcpProbe />)
  await settle()
  h.render(<AcpProbe />)
  expect(h.rows()).toHaveLength(1)
  expect(h.rows()[0]).toContain('Review')
  expect(h.rows()[0]).toContain('Review the diff')
  flushSync(() => api!.onKey('enter', false))
  h.render(<AcpProbe />)
  expect(api!.text).toBe('$review ')
  expect(parts()).toContainEqual({ type: 'skill', name: 'review', path: 'acp://skill/review' })
  h.root.unmount?.()
  realState.set({ threads: [], open: emptyThreadState() } as any)
})

// The Folders chip is a directory picker: Enter drills in without attaching,
// Use this folder attaches the folder being browsed, Escape cancels.
test('drilling attaches nothing; Use this folder attaches the browsed folder intact', async () => {
  catalogs.set('local:row-1', [])
  const h = harness()
  const key = async (name: string) => { flushSync(() => api!.onKey(name, false)); await settle(); h.render(<Probe initial="look in @folder:" />) }
  h.render(<Probe initial="look in @folder:" />)
  await settle()
  h.render(<Probe initial="look in @folder:" />)
  // Rows: Use this folder, docs, src (the file is not a folder row).
  expect(h.rows()).toHaveLength(3)
  expect(h.rows()[0]).toContain('Use this folder')
  await key('down')
  await key('enter') // into docs: no attach, the trigger text stands
  expect(api!.text).toBe('look in @folder:')
  // Rows now: Use this folder, .., My Notes (draft).
  expect(h.rows()).toHaveLength(3)
  await key('down')
  await key('down')
  await key('enter') // into My Notes (draft)
  expect(api!.text).toBe('look in @folder:')
  await key('enter') // Use this folder (the highlight resets to the first row)
  expect(api!.text).toBe('look in @"My Notes (draft)" ')
  const parts = api!.buildParts() as { type: string; path?: string }[]
  expect(parts.find((part) => part.type === 'mention')?.path).toBe('koko://folder/docs%2FMy%20Notes%20(draft)')
  h.root.unmount()
})

test('escape cancels the folder picker without attaching', async () => {
  const h = harness()
  h.render(<Probe initial="look in @folder:" />)
  await settle()
  h.render(<Probe initial="look in @folder:" />)
  expect(api!.onKey('escape', false)).toBe(true)
  await settle()
  h.render(<Probe initial="look in @folder:" />)
  expect(api!.onKey('enter', false)).toBe(false)
  expect(api!.text).toBe('look in @folder:')
  h.root.unmount()
})

// #857: Shift+Enter inserts a skill's instructions as text, not as a `$name` chip.
const SKILL_MD = '---\nname: release-notes\ndescription: Draft release notes\n---\n\n# Release notes\n\nRead the merged pull requests and draft notes.\n'

test('Shift+Enter on a skill inserts its instructions without front matter, and Send waits while they load', async () => {
  catalogs.set('local:row-1', [skill('release-notes', 'Draft release notes')])
  const h = harness()
  h.render(<Probe initial="Please $rel" />)
  await settle()
  h.render(<Probe initial="Please $rel" />)
  expect(h.has('completion-insert-text')).toBe(true)
  flushSync(() => { expect(api!.onKey('enter', true)).toBe(true) })
  await settle()
  h.render(<Probe initial="Please $rel" />)
  // The read names the listed skill and this chat's project and agent; the draft is untouched until it lands.
  expect(reads.at(-1)).toEqual({ path: '/skills/release-notes', project_id: 'row-1', provider: 'claude-code', instance: 'default', max_bytes: 64 * 1024 })
  expect(api!.text).toBe('Please $rel')
  expect(api!.inserting).toBe(true)
  expect(h.has('completion-skill-text-loading')).toBe(true)
  landRead({ content: SKILL_MD })
  await settle()
  h.render(<Probe initial="Please $rel" />)
  expect(api!.text).toBe('Please # Release notes\n\nRead the merged pull requests and draft notes.')
  expect(api!.inserting).toBe(false)
  // Plain text, not a skill chip: nothing in the parts invokes the skill.
  expect((api!.buildParts() as { type: string }[]).some((part) => part.type === 'skill')).toBe(false)
  h.root.unmount()
})

test('an attached plugin skill in the @ list shows the Shift+Enter hint and its loading state, and inserts as text', async () => {
  catalogs.set('local:row-1', [{ ...skill('release-notes', 'Draft release notes'), scope: 'plugin', display_name: 'Release Notes' } as SkillInfo])
  const h = harness()
  const initial = '@Release Notes please @rel'
  h.render(<Probe initial={initial} />)
  await settle()
  h.render(<Probe initial={initial} />)
  expect(h.has('completion-attached-group')).toBe(true)
  // Move the highlight onto the attached row (the first row) wherever it started.
  for (let step = 0; step < 12 && !h.rows()[0]?.includes('Insert as text'); step++) {
    flushSync(() => api!.onKey('down', false))
    h.render(<Probe initial={initial} />)
  }
  expect(h.rows()[0]).toContain('Release Notes')
  expect(h.rows()[0]).toContain('Insert as text')
  expect(h.has('completion-insert-text')).toBe(true)
  expect(h.has('completion-remove-0')).toBe(true)
  flushSync(() => { expect(api!.onKey('enter', true)).toBe(true) })
  await settle()
  h.render(<Probe initial={initial} />)
  expect(reads.at(-1)).toEqual({ path: '/skills/release-notes', project_id: 'row-1', provider: 'claude-code', instance: 'default', max_bytes: 64 * 1024 })
  expect(api!.inserting).toBe(true)
  expect(h.has('completion-skill-text-loading')).toBe(true)
  expect(h.rows()[0]).toContain('Inserting text')
  landRead({ content: SKILL_MD })
  await settle()
  h.render(<Probe initial={initial} />)
  expect(api!.text).toBe('@Release Notes please # Release notes\n\nRead the merged pull requests and draft notes.')
  expect(api!.inserting).toBe(false)
  h.root.unmount()
})
