import { afterEach, expect, spyOn, test } from 'bun:test'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { FREE_CHAT_PROJECT_ID, type ProviderStatus, type SavedSession, type Thread } from '../../../../packages/koko-client/src/types.ts'
import * as composer from '../composer/store.ts'
import type { MachineHub } from '../machines/hub.ts'
import * as machines from '../machines/index.ts'
import * as app from '../state.ts'
import { resumeSession } from './actions.ts'
import { openCurrentSessions, openSessionScope, registerDraftSessionScope, useSessionSource, type SessionSource } from './sessionSource.ts'
import { getNav, setNav, type NavState } from './store.ts'

const entry = createRequire(import.meta.url).resolve('@gpuix/react')
// The headless reconciler is internal to GPUIX and has no public import path.
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const previous = getNav()
const cleanup: Array<() => void> = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
  setNav({ sessions: previous.sessions, page: previous.page })
})

async function until(condition: () => boolean) {
  for (let i = 0; i < 50 && !condition(); i++) await new Promise<void>((resolve) => setImmediate(resolve))
  expect(condition()).toBe(true)
}

function daemon(machineId: string, online = true) {
  const listeners = new Set<() => void>()
  const calls: { method: string; params: unknown; resolve: (value: unknown) => void; reject: (error: Error) => void }[] = []
  const handle = {
    status: online ? 'open' : 'closed',
    info: { machine_id: machineId },
    call(method: string, params: unknown) {
      const { promise, resolve, reject } = Promise.withResolvers<unknown>()
      calls.push({ method, params, resolve, reject })
      return promise
    },
    onStatus(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  return {
    calls,
    client: handle as unknown as KokoClient,
    setOnline(open: boolean) {
      handle.status = open ? 'open' : 'closed'
      if (open) handle.info = { machine_id: machineId }
      for (const listener of listeners) listener()
    },
  }
}

function fixture(online = true) {
  const desk = daemon('desk'), studio = daemon('studio', online)
  const copies = [
    { machineId: 'desk', project: { id: 'desk-project' } },
    { machineId: 'studio', project: { id: 'studio-project' } },
  ]
  let projectOwner = 'studio'
  const refreshCalls: string[] = []
  const hub = {
    machineCount: 2,
    localMachineId: 'desk',
    view: () => ({ projects: [{ key: 'shared', primary: copies[0], instances: copies }] }),
    connections: () => [{ record: { machineId: 'studio', name: 'Studio' } }],
    onMachinesChanged: () => () => {},
    set: { handleFor: () => studio.client, machineOfProject: (id: string) => id === 'desk-project' ? 'desk' : projectOwner },
    async refreshMachineLists(machineId: string) { refreshCalls.push(machineId) },
  }
  const hubSpy = spyOn(machines, 'machineHub').mockReturnValue(hub as unknown as MachineHub)
  const localSpy = spyOn(app, 'localClient').mockReturnValue(desk.client)
  const select = spyOn(app, 'selectThread').mockResolvedValue(undefined)
  const refresh = spyOn(app, 'refreshLists').mockResolvedValue(undefined)
  cleanup.push(() => { hubSpy.mockRestore(); localSpy.mockRestore(); select.mockRestore(); refresh.mockRestore() })
  return { desk, studio, select, refresh, refreshCalls, moveRowToDesk: () => { projectOwner = 'desk' } }
}

const saved: SavedSession = { id: 'provider-session', provider: 'codex', title: 'Saved session', cwd: '/work', updated_at: '2026-12-01T00:00:00Z' }
const imported = { id: 'already-known-on-desk-too' } as Thread
const providers = [{ kind: 'codex', available: true }] as ProviderStatus[]

function picker(scope: NonNullable<NavState['sessions']>) {
  let source: SessionSource
  function Probe({ projectId }: { projectId: string | null }) { source = useSessionSource(scope, projectId); return null }
  const root = createRoot({ applyBatch() { return [] } })
  cleanup.push(() => { flushSync(() => root.render(null)) })
  return { render: (projectId: string | null) => flushSync(() => root.render(<Probe projectId={projectId} />)), source: () => source! }
}

test('the focused remote thread wins an id collision, and a remote free chat keeps its machine', () => {
  fixture()
  const desk = { id: 'duplicate', project_id: 'desk-project' } as Thread
  const studio = { id: 'duplicate', project_id: FREE_CHAT_PROJECT_ID, machineId: 'studio' } as app.StateThread
  const state = spyOn(app, 'getState').mockReturnValue({ ...app.getState(), selectedId: studio.id, selectedMachineId: 'studio', threads: [desk, studio] })
  cleanup.push(() => state.mockRestore())
  openCurrentSessions()
  expect(getNav().sessions).toEqual({ projectId: null, machineId: 'studio' })
  openSessionScope()
  expect(JSON.stringify(getNav().sessions)).toBe('{"projectId":null}')
})

test('the shared-project launcher follows the visible draft, then its remembered remote checkout while offline', () => {
  fixture(false)
  const state = spyOn(app, 'getState').mockReturnValue({ ...app.getState(), selectedId: null, draft: { projectId: 'desk-project' } })
  const data = composer.getData()
  const draft = spyOn(composer, 'getData').mockReturnValue({ ...data, draft: { ...data.draft, machineManual: { shared: 'studio' } } })
  cleanup.push(() => { state.mockRestore(); draft.mockRestore() })
  const release = registerDraftSessionScope(app.getFocusedPaneId(), 'desk-project', 'desk')
  cleanup.push(release)
  openCurrentSessions()
  expect(getNav().sessions).toEqual({ projectId: 'desk-project', machineId: 'desk' })
  release()
  openCurrentSessions()
  expect(getNav().sessions).toEqual({ projectId: 'desk-project', machineId: 'studio' })
})

test('scoped discovery uses the remote checkout, and All projects still queries that machine', async () => {
  const { desk, studio } = fixture()
  const probe = picker({ projectId: 'desk-project', machineId: 'studio' })
  probe.render('desk-project')
  await until(() => studio.calls.length === 1)
  expect(probe.source().loading).toBe(true)
  expect(studio.calls[0]).toMatchObject({ method: 'providers.list', params: { project_id: 'studio-project' } })
  studio.calls[0]!.resolve({ providers })
  await until(() => !probe.source().loading)
  expect(probe.source().providers).toEqual(providers)

  probe.render(null)
  await until(() => studio.calls.length === 2)
  expect(studio.calls[1]).toMatchObject({ method: 'providers.list', params: {} })
  studio.calls[1]!.resolve({ providers: [] })
  await until(() => !probe.source().loading)
  expect(probe.source().providers).toEqual([])

  probe.render('desk-project')
  await until(() => !probe.source().loading)
  expect(probe.source().providers).toEqual(providers)
  expect(studio.calls).toHaveLength(2)
  expect(desk.calls).toHaveLength(0)
})

test('the original project owner stays pinned while offline and is rediscovered on reconnect', async () => {
  const { desk, studio, moveRowToDesk } = fixture(false)
  const probe = picker({ projectId: 'studio-project' })
  probe.render(null)
  expect(probe.source()).toMatchObject({ client: null, machineId: 'studio', loading: false, error: expect.stringContaining('Studio is offline') })
  moveRowToDesk()
  probe.render('studio-project')
  expect(probe.source().machineId).toBe('studio')
  expect(desk.calls).toHaveLength(0)
  flushSync(() => studio.setOnline(true))
  await until(() => studio.calls.length === 1)
  expect(probe.source().client).toBe(studio.client)
  studio.calls[0]!.reject(new Error('provider detection failed'))
  await until(() => !!probe.source().error)
  expect(probe.source().loading).toBe(false)
  flushSync(probe.source().reload)
  await until(() => studio.calls.length === 2)
  expect(probe.source()).toMatchObject({ loading: true, error: null })
  studio.calls[1]!.resolve({ providers })
  await until(() => !probe.source().loading)
  expect(probe.source()).toMatchObject({ providers, error: null })
  expect(desk.calls).toHaveLength(0)
})

test('resume imports, refreshes and selects on the same checkout', async () => {
  const { studio, select, refresh, refreshCalls } = fixture()
  const scope = { projectId: 'desk-project', machineId: 'studio' }
  setNav({ sessions: scope, page: 'notes' })
  const done = resumeSession(saved, 'desk-project', scope, studio.client, 'studio')
  expect(studio.calls[0]).toMatchObject({ method: 'sessions.resume', params: { provider: 'codex', session_id: saved.id, project_id: 'studio-project' } })
  studio.calls[0]!.resolve(imported)
  await done
  expect(refreshCalls).toEqual(['studio'])
  expect(refresh).not.toHaveBeenCalled()
  expect(select).toHaveBeenCalledWith(imported.id, 'studio')
  expect(getNav()).toMatchObject({ page: 'home', sessions: null })
})

test('a reply from a closed dialog does not override a reopened dialog with identical filters', async () => {
  const { studio, select, refreshCalls } = fixture()
  const scope = { projectId: 'desk-project', machineId: 'studio' }
  setNav({ sessions: scope, page: 'notes' })
  const done = resumeSession(saved, null, scope, studio.client, 'studio')
  expect(studio.calls[0]?.params).toMatchObject({ project_id: null })
  setNav({ sessions: null })
  const reopened = { ...scope }
  setNav({ sessions: reopened })
  studio.calls[0]!.resolve(imported)
  await done
  expect(refreshCalls).toEqual(['studio'])
  expect(select).not.toHaveBeenCalled()
  expect(getNav().sessions).toBe(reopened)
  expect(getNav().page).toBe('notes')
})

test('a reply from a replaced connection cannot navigate even if the proxy and dialog are unchanged', async () => {
  const { studio, select, refreshCalls } = fixture()
  const scope = { projectId: 'desk-project', machineId: 'studio' }
  setNav({ sessions: scope, page: 'notes' })
  const done = resumeSession(saved, null, scope, studio.client, 'studio')
  studio.setOnline(false)
  studio.setOnline(true)
  studio.calls[0]!.resolve(imported)
  await done
  expect(refreshCalls).toEqual([])
  expect(select).not.toHaveBeenCalled()
  expect(getNav().sessions).toBe(scope)
  expect(getNav().page).toBe('notes')
})
