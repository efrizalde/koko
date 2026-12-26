/**
 * Evidence captures for #1908 (a damaged thread names why it cannot be
 * read): a scratch daemon seeds one healthy thread and one idle thread,
 * then a stored event row of the idle thread is corrupted in SQLite and
 * the daemon restarts, so startup recovery meets the damage the way a
 * real launch would. After mode captures the Damaged row and the problem
 * explanation where the composer was. Before mode runs the same seed on
 * the base build, where the idle damaged thread keeps its generic state.
 * After-archived mode archives the thread before corrupting it, then opens
 * it from the Archived dialog, where the copy must not tell an archived
 * thread to archive itself.
 *
 *   bun scripts/damaged-thread-shots.ts --kokod <path> --out <dir> --mode after [--app-root <dir>] [--port 4431]
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { capture, launch, type Fixture } from '../native/check-harness.ts'
import { KokoClient } from '../../../packages/koko-client/src/client.ts'

const argv = process.argv.slice(2)
const arg = (name: string, fallback?: string) => {
  const at = argv.indexOf(`--${name}`)
  const value = at >= 0 ? argv[at + 1] : fallback
  if (value === undefined) throw new Error(`--${name} is required`)
  return value
}
const out = path.resolve(arg('out'))
const kokod = path.resolve(arg('kokod'))
const mode = arg('mode', 'after')
const port = Number(arg('port', '4431'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
mkdirSync(out, { recursive: true })

async function startDaemon(data: string, seedPort: number): Promise<ChildProcess> {
  rmSync(path.join(data, 'daemon.port'), { force: true })
  const daemon = spawn(kokod, ['--data-dir', data, '--port', String(seedPort)], { stdio: 'inherit', env: { ...process.env, KOKO_HEADLESS: '1' } })
  const deadline = Date.now() + 60_000
  while (!existsSync(path.join(data, 'daemon.port'))) {
    if (daemon.exitCode !== null || Date.now() > deadline) throw new Error('The scratch daemon did not start')
    await Bun.sleep(50)
  }
  return daemon
}

async function seed(data: string, seedPort: number): Promise<{ threadId: string; projectId: string }> {
  rmSync(data, { recursive: true, force: true })
  const project = path.join(data, 'project')
  mkdirSync(project, { recursive: true })
  writeFileSync(path.join(project, 'notes.md'), '# Notes\n')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'pipe' })
  git('init', '-q')
  git('config', 'user.email', 'demo@example.com')
  git('config', 'user.name', 'Demo')
  git('add', '.')
  git('commit', '-qm', 'Notes')
  const daemon = await startDaemon(data, seedPort)
  const token = readFileSync(path.join(data, 'daemon.token'), 'utf8').trim()
  const client = new KokoClient(
    { url: `ws://127.0.0.1:${seedPort}/ws`, token },
    { createSocket: (url, auth) => new WebSocket(url, { headers: { origin: 'tauri://localhost', Authorization: `Bearer ${auth}` } } as unknown as string[]) },
  )
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Connection timeout')), 15_000)
    client.onStatus((status) => status === 'open' && (clearTimeout(timer), resolve()))
    client.connect()
  })
  const call = client.call.bind(client) as (method: string, params: unknown) => Promise<any>
  const added = await call('projects.add', { path: project, name: 'Release notes' })
  await call('threads.create', { project_id: added.id, title: 'Water the plants', provider: { kind: 'codex', instance: 'default' } })
  const damaged = await call('threads.create', { project_id: added.id, title: 'Plan the release notes', provider: { kind: 'codex', instance: 'default' } })
  if (mode === 'after-archived') await call('threads.archive', { thread_id: damaged.id })
  client.close()
  daemon.kill()
  await Bun.sleep(500)
  // Corrupt one stored event of the idle thread, the way disk damage or a
  // partial write would leave it: a known kind missing its fields.
  const db = path.join(data, 'state.sqlite')
  execFileSync('python3', ['-c', `
import sqlite3, sys
db, thread_id = sys.argv[1], sys.argv[2]
con = sqlite3.connect(db)
con.execute(
  "INSERT INTO events (thread_id, turn_id, at, kind, payload) VALUES (?, NULL, '2026-12-26T00:00:00Z', 'provider_notice', ?)",
  (thread_id, '{"kind":"provider_notice"}'),
)
con.commit()
con.close()
`, db, damaged.id])
  const restarted = await startDaemon(data, seedPort)
  process.on('exit', () => restarted.exitCode === null && restarted.kill())
  const verify = new KokoClient(
    { url: `ws://127.0.0.1:${seedPort}/ws`, token },
    { createSocket: (url, auth) => new WebSocket(url, { headers: { origin: 'tauri://localhost', Authorization: `Bearer ${auth}` } } as unknown as string[]) },
  )
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Connection timeout')), 15_000)
    verify.onStatus((status) => status === 'open' && (clearTimeout(timer), resolve()))
    verify.connect()
  })
  const listed = await (verify.call.bind(verify) as (method: string, params: unknown) => Promise<any>)('threads.list', { include_archived: true })
  console.log('listed threads', JSON.stringify((listed.threads ?? listed).map((t: any) => ({ title: t.title, status: t.status, problem: t.problem ?? null }))))
  verify.close()
  return { threadId: damaged.id, projectId: added.id }
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${mode}-${variant}`)
  const { threadId, projectId } = await seed(data, port + (variant === 'light' ? 1 : 0))
  const f = await launch(path.join(appRoot, 'src/main.tsx'), {
    KOKO_APPEARANCE: variant,
    KOKO_DATA_DIR: data,
    KOKOD: kokod,
    KOKO_CLIENT_CONFIG_DIR: path.join(data, 'client'),
    KOKO_GPUIX_ENVIRONMENT: 'local',
    KOKO_URL: '',
    KOKO_TOKEN: '',
    KOKO_HEADLESS: '1',
    KOKO_REDUCED_MOTION: '1',
  })
  try {
    await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 90_000 })
    if (mode === 'after-archived') {
      await f.app.getByTestId(`archived-${projectId}`).waitFor({ timeoutMs: 30_000 })
      await f.app.getByTestId(`archived-${projectId}`).click()
      await f.app.getByTestId('archived-dialog').waitFor({ timeoutMs: 15_000 })
      await f.app.getByTestId(`archived-thread-${threadId}`).waitFor({ timeoutMs: 15_000 })
      await f.app.getByTestId(`archived-thread-${threadId}`).click()
      await Bun.sleep(1500)
    } else {
      await f.app.getByTestId(`thread-${threadId}`).waitFor({ timeoutMs: 30_000 })
      await Bun.sleep(1500)
      for (let attempt = 0; ; attempt++) {
        await f.app.getByTestId(`thread-${threadId}`).click().catch(() => {})
        await Bun.sleep(1500)
        const text = await painted(f)
        if (!text.includes('Continue') || attempt >= 5) break
      }
    }
    for (let i = 0; i < 10 && (await painted(f)).includes('Sign in Codex'); i++) {
      await f.app.getByText('Not now').click().catch(() => {})
      await Bun.sleep(800)
    }
    if (mode === 'after' || mode === 'after-archived') {
      await f.app.getByTestId('thread-damaged-problem').waitFor({ timeoutMs: 15_000 }).catch(async (error) => {
        await capture(f, path.join(out, `damaged-debug-${variant}.png`))
        throw error
      })
      const text = (await painted(f)).replace(/\s+/g, ' ')
      assert.ok(text.includes('This thread cannot be read'), 'the page names why it cannot be read')
      assert.ok(text.includes('Its data is untouched'), 'the page says the data is untouched')
      if (mode === 'after-archived') {
        assert.ok(text.includes('Delete it, or update Koko and restart'), 'archived copy names delete or update')
        assert.ok(!text.includes('Archive or delete it'), 'archived copy does not say archive itself')
      }
    }
    // The generic open-failure toast dismisses itself; capture after it.
    await Bun.sleep(7000)
    await capture(f, path.join(out, `damaged-${mode}-${variant}.png`))
    console.log(`shot damaged-${mode}-${variant}`)
  } catch (error) {
    console.error('PAINTED AT FAILURE:\n' + (await painted(f).catch(() => '')).slice(0, 3000))
    console.error(f.diagnostics())
    throw error
  } finally {
    await f.close().catch(() => {})
  }
}

const variants = (process.env.SHOT_VARIANTS?.split(',') ?? ['dark', 'light']) as ('dark' | 'light')[]
for (const variant of variants) await run(variant)
console.log('done')
process.exit(0)
