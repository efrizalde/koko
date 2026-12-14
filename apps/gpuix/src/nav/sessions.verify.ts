import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PROTOCOL_VERSION } from '../../../../packages/koko-client/src/types.ts'
import { launchFixture } from '../requests/harness.ts'
import { acquirePreviewUiLock } from '../../scripts/preview-ui-lock.ts'

const dir = mkdtempSync(path.join(tmpdir(), 'koko-sessions-'))
const at = new Date().toISOString()
const project = { id: 'project', name: 'Atlas', path: dir, is_git: true, repo: { root_commit: 'shared' }, created_at: at, updated_at: at }
const remote = { ...project, id: 'other-project', path: '/work/atlas' }
const thread = { id: 'remote', project_id: remote.id, title: 'Remote chat', provider: { kind: 'omp', instance: 'default' }, status: 'idle', last_seq: 0, created_at: at, updated_at: at }
const destinations: string[] = []
const providers = ['codex', 'omp'].map(kind => ({ kind, display_name: kind, available: true, instances: ['default'], models: [] }))
const resumes: string[] = []
const searches: string[] = []
const remoteLists: (string | null)[] = []
let imported = false
let releaseSearch: (() => void) | undefined
let finishFirst: (() => void) | undefined
const server = Bun.serve<{ machine: string }>({ hostname: '127.0.0.1', port: 0, fetch(req, s) {
  const machine = new URL(req.url).pathname.startsWith('/other/') ? 'other' : 'local'
  if (!s.upgrade(req, { data: { machine } })) return new Response(null, { status: 400 })
}, websocket: {
  message(ws, raw) {
    const { id, method, params: p } = JSON.parse(String(raw))
    const reply = (result: unknown) => { ws.send(JSON.stringify({ jsonrpc: '2.0', id, result })) }
    const { machine } = ws.data
    const owner = machine === 'other' ? remote : project
    switch (method) {
      case 'daemon.info': return reply({ protocol_version: PROTOCOL_VERSION, version: '0.20.0', environment_id: machine, machine_id: machine, features: [] })
      case 'network.status': return reply({ enabled: false, self_machine: { machine_id: machine, name: machine }, members: [], found: [], outbox: { queued: 0, failed: 0 } })
      case 'tasks.list': return reply({ tasks: [] })
      case 'outbox.list': return reply({ items: [] })
      case 'projects.list': return reply({ projects: [owner] })
      case 'threads.list': return reply({ threads: machine === 'other' ? [thread] : imported ? [{ ...thread, id: 'closed-dialog', project_id: owner.id, title: 'Earlier import' }] : [], activity: [] })
      case 'providers.list': return reply({ providers: machine === 'other' ? providers.slice(1) : providers })
      case 'sessions.list': {
        if (machine === 'other') remoteLists.push(p.project_id)
        if (p.query === 'pages') {
          const start = Number(p.cursor)
          const total = p.provider === 'codex' ? 102 : 1
          const sessions = Array.from({ length: Math.min(50, total - start) }, (_, i) => ({
            provider: p.provider, id: `${start + i}`, title: `${p.provider} page row ${start + i}`,
            cwd: owner.path, updated_at: new Date(Date.UTC(2026, 0, 1, 0, 0, (p.provider === 'codex' ? 200 : 1) - start - i)).toISOString(),
          }))
          return reply({ sessions, next_cursor: start + 50 < total ? String(start + 50) : null })
        }
        const sessions = ['History', 'Merge', 'Draft'].map((name, index) => ({
          provider: p.provider, id: `${p.provider}-${name}`, title: `${p.provider} ${name} ${p.project_id ?? 'global'}`,
          cwd: owner.path, updated_at: new Date(Date.UTC(2026, 0, 10 - index)).toISOString(),
        })).filter(s => s.title.toLowerCase().includes((p.query ?? '').toLowerCase()))
        if (p.query) searches.push(p.query)
        if (p.query === 'hist') {
          releaseSearch = () => reply({ sessions, next_cursor: null })
          return
        }
        return reply({ sessions, next_cursor: null })
      }
      case 'sessions.resume':
        resumes.push(p.session_id)
        destinations.push(`${machine}:${p.project_id ?? 'global'}`)
        if (resumes.length === 1) finishFirst = () => {
          imported = true
          reply({ id: 'closed-dialog' })
        }
        else reply({ id: machine === 'other' ? thread.id : 'chosen' })
        return
      case 'threads.get': return reply({ thread: { ...thread, id: p.thread_id, project_id: owner.id }, transcript: [], pending_approvals: [], pending_questions: [] })
      case 'events.subscribe': return reply({ subscription_id: 'fixture', head_seq: 0 })
      default: return reply({})
    }
  },
} })
let close: (() => Promise<void>) | undefined
let diagnostics: (() => string) | undefined
let release: (() => void) | undefined
try {
  release = acquirePreviewUiLock()
  writeFileSync(path.join(dir, 'machines.json'), JSON.stringify({ version: 1, machines: [
    { machineId: 'local', name: 'Local', routes: [], legacyProfileId: 'local', member: false },
    { machineId: 'other', name: 'Other', routes: [{ kind: 'direct_advertised', url: `http://127.0.0.1:${server.port}/other` }], member: false },
  ] }))
  writeFileSync(path.join(dir, 'machine%3Aother.token'), 'fixture')
  const fixture = await launchFixture(path.join(import.meta.dir, 'sessions.fixture.tsx'), {
    KOKO_DATA_DIR: dir, KOKO_CLIENT_CONFIG_DIR: dir, KOKO_GPUIX_CREDENTIALS_DIR: dir,
    KOKO_URL: `ws://127.0.0.1:${server.port}/ws`, KOKO_TOKEN: 'fixture', GPUIX_BACKGROUND: '1', KOKO_NO_ACTIVATE: '1',
  })
  close = fixture.close
  diagnostics = fixture.diagnostics
  const { app } = fixture
  const byId = (id: string) => app.getByTestId(id)
  const wait = async (label: string, ready: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 5000
    while (!await ready()) {
      if (Date.now() > deadline) throw Error(`Missing ${label}: ${JSON.stringify((await app.call('getPaintedText', {})).text)}`)
      await app.clock.fastForward(32)
    }
  }
  const gone = (id: string) => wait(`${id} dismissal`, async () => (await byId(id).count()) === 0)
  const first = (title: string) => wait(title, async () => !!await byId('session-0').getByText(title).count())
  const click = async (id: string) => {
    await wait(id, async () => !!await byId(id).count())
    await app.clock.fastForward(300)
    await byId(id).click()
  }
  const snapshot = async (name: string) => {
    if (process.env.KOKO_VERIFY_OUTPUT) await app.screenshot({ path: path.join(process.env.KOKO_VERIFY_OUTPUT, `${name}.png`) })
  }
  await click('resume-session')
  await first('History project')
  await click('sessions-agent')
  await byId('sessions-agent-omp').waitFor()
  await app.clock.fastForward(300)
  await snapshot('sessions-agent')
  await click('sessions-agent-omp')
  await gone('sessions-agent-menu')
  await first('omp History project')
  await click('sessions-project')
  await click('sessions-project-all')
  await gone('sessions-project-menu')
  await first('omp History global')
  await byId('sessions-project').press('enter')
  await byId('sessions-project-menu').waitFor()
  await app.call('keystrokes', { keys: 'escape' })
  await gone('sessions-project-menu')
  assert.equal(await byId('sessions-dialog').count(), 1)
  await click('sessions-agent')
  await byId('sessions-agent-menu').waitFor()
  await app.mouse.click({ x: 20, y: 400 })
  await gone('sessions-agent-menu')
  assert.equal(await byId('sessions-dialog').count(), 1)
  await byId('sessions-input').fill('hist')
  await wait('pending search', () => !!releaseSearch)
  await byId('sessions-input').fill('mer')
  await byId('sessions-input').fill('merge')
  releaseSearch!()
  await first('omp Merge global')
  assert.deepEqual(searches, ['hist', 'merge'])
  await byId('sessions-input').press('enter')
  await wait('resume request', () => !!finishFirst)
  assert.deepEqual(resumes, ['omp-Merge'])
  await click('dialog-close')
  await gone('sessions-dialog')
  await click('resume-session')
  await first('History project')
  await byId('sessions-input').fill('pages')
  await first('codex page row 0')
  assert.match(await byId('session-99').textContent(), /codex page row 99/)
  await app.mouse.wheel({ x: 500, y: 400 }, 0, -10000)
  await app.clock.fastForward(300)
  await app.getByText('Next sessions').click()
  await first('codex page row 100')
  assert.match(await byId('session-2').textContent(), /omp page row 0/)
  finishFirst!()
  await wait('earlier import in sidebar', async () => !!await byId('thread-closed-dialog').count())
  await first('codex page row 100')
  await app.getByText('Previous sessions').click()
  await first('codex page row 0')
  await byId('sessions-input').fill('draft')
  await first('Draft project')
  assert.equal(await byId('selected-thread').textContent(), 'Draft')
  await snapshot('sessions-results')
  await click('session-0')
  await gone('sessions-dialog')
  await wait('chosen thread', async () => (await byId('selected-thread').textContent()) === 'chosen')
  await click('thread-remote')
  await wait('remote thread', async () => (await byId('selected-thread').textContent()) === thread.id)
  await click('resume-session')
  await first('omp History other-project')
  assert.deepEqual(remoteLists, ['other-project'])
  await click('sessions-project')
  await click('sessions-project-all')
  await first('omp History global')
  assert.equal(remoteLists.at(-1), null)
  await click('sessions-project')
  await click('sessions-project-current')
  await first('omp History other-project')
  assert.equal(remoteLists.at(-1), 'other-project')
  await click('sessions-resume')
  await gone('sessions-dialog')
  assert.deepEqual(destinations, ['local:global', 'local:project', 'other:other-project'])
  console.log('PASS: sidebar, filters, Escape, outside press, search, Enter, close/reopen during resume, paging, row selection, remote checkout')
} catch (error) {
  console.error(diagnostics?.())
  throw error
} finally {
  await close?.()
  server.stop(true)
  release?.()
  rmSync(dir, { recursive: true, force: true })
}
