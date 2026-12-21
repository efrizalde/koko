/**
 * Evidence captures for #114 (persistent thread goal): a scratch daemon
 * with one thread whose goal is set through `threads.goal.set`. The real
 * app must show the goal as one quiet header chip, open the editor from
 * the chip, and show the paused state after pausing there.
 *
 *   bun scripts/goal-shots.ts --kokod <path> --out <dir> [--port 4431]
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { capture, launch, type Fixture } from '../native/check-harness.ts'
import { waitForPainted } from '../src/requests/harness.ts'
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
const port = Number(arg('port', '4431'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
mkdirSync(out, { recursive: true })

const GOAL = 'Ship the parser rewrite with its tests green'

async function seed(data: string, runPort: number) {
  rmSync(data, { recursive: true, force: true })
  const project = path.join(data, 'project')
  mkdirSync(project, { recursive: true })
  writeFileSync(path.join(project, 'README.md'), '# Goal demo\n')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'pipe' })
  git('init', '-q')
  git('config', 'user.email', 'demo@example.com')
  git('config', 'user.name', 'Demo')
  git('add', '.')
  git('commit', '-qm', 'Demo')
  const daemon = spawn(kokod, ['--data-dir', data, '--port', String(runPort)], { stdio: 'inherit', env: { ...process.env, KOKO_HEADLESS: '1' } })
  const stop = () => daemon.exitCode === null && daemon.kill()
  process.on('exit', stop)
  const deadline = Date.now() + 60_000
  while (!existsSync(path.join(data, 'daemon.port'))) {
    if (daemon.exitCode !== null || Date.now() > deadline) throw new Error('The scratch daemon did not start')
    await Bun.sleep(50)
  }
  const token = readFileSync(path.join(data, 'daemon.token'), 'utf8').trim()
  const client = new KokoClient(
    { url: `ws://127.0.0.1:${runPort}/ws`, token },
    { createSocket: (url, auth) => new WebSocket(url, { headers: { origin: 'tauri://localhost', Authorization: `Bearer ${auth}` } } as unknown as string[]) },
  )
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Connection timeout')), 15_000)
    client.onStatus((status) => status === 'open' && (clearTimeout(timer), resolve()))
    client.connect()
  })
  const call = client.call.bind(client) as (method: string, params: unknown) => Promise<any>
  const info = await call('daemon.info', {})
  assert.ok(info.features?.includes('thread.goal.v1'), 'the daemon lists the goal feature')
  const added = await call('projects.add', { path: project, name: 'Goal demo' })
  const thread = await call('threads.create', { project_id: added.id, title: 'Parser rewrite', provider: { kind: 'codex', instance: 'default' } })
  const goal = await call('threads.goal.set', { thread_id: thread.id, text: GOAL })
  assert.equal(goal.text, GOAL)
  assert.deepEqual(await call('threads.goal.get', { thread_id: thread.id }), goal)
  client.close()
  return thread.id as string
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${variant}`)
  const threadId = await seed(data, port + (variant === 'light' ? 1 : 0))
  const f = await launch(path.join(appRoot, 'src/main.tsx'), {
    KOKO_APPEARANCE: variant,
    KOKO_DATA_DIR: data,
    KOKOD: kokod,
    KOKO_CLIENT_CONFIG_DIR: path.join(data, 'client'),
    KOKO_GPUIX_CREDENTIALS_DIR: path.join(data, 'credentials'),
    KOKO_GPUIX_ENVIRONMENT: 'local',
    KOKO_URL: '',
    KOKO_HEADLESS: '1',
    KOKO_REDUCED_MOTION: '1',
  })
  try {
    await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 90_000 })
    await f.app.getByTestId(`thread-${threadId}`).waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId(`thread-${threadId}`).click()
    await f.app.getByTestId('header-goal').waitFor({ timeoutMs: 15_000 })
    await Bun.sleep(800)
    for (let i = 0; i < 10 && (await painted(f)).includes('Sign in Codex'); i++) {
      await f.app.getByText('Not now').click()
      await Bun.sleep(800)
    }
    await waitForPainted(f.app, GOAL, 15_000)
    await capture(f, path.join(out, `goal-chip-${variant}.png`))
    console.log(`shot goal-chip-${variant}`)

    // The chip is the one control that opens the editor.
    await f.app.getByTestId('header-goal').click()
    await f.app.getByTestId('goal-dialog').waitFor({ timeoutMs: 15_000 })
    await waitForPainted(f.app, 'tokens each turn', 15_000)
    await Bun.sleep(600)
    await capture(f, path.join(out, `goal-dialog-${variant}.png`))
    console.log(`shot goal-dialog-${variant}`)

    // Pausing from the editor mutes the chip and names the state.
    await f.app.getByTestId('goal-pause').click()
    await waitForPainted(f.app, `Paused · ${GOAL}`, 15_000)
    await Bun.sleep(600)
    await capture(f, path.join(out, `goal-paused-${variant}.png`))
    console.log(`shot goal-paused-${variant}`)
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
