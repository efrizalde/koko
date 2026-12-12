/**
 * Evidence captures for #284 (keep awake while working): a scratch daemon with one long-running
 * turn, the real app in Settings › Background activity. Asserts the row's battery copy, that
 * daemon.activity reports no hold while the setting is off, and that turning it on during the
 * turn engages the hold (or honestly reports unsupported on a host without an assertion, as in
 * a container without logind). Turning it off releases at once.
 *
 *   bun scripts/keep-awake-shots.ts --kokod <path> --out <dir> [--port 4495]
 *
 * Writes `keep-awake-{off,on}-{dark,light}.png`.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
const port = Number(arg('port', '4495'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
mkdirSync(out, { recursive: true })

async function connect(data: string, runPort: number) {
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
  return { client, call: client.call.bind(client) as (method: string, params: unknown) => Promise<any> }
}

async function seed(data: string, runPort: number): Promise<string> {
  rmSync(data, { recursive: true, force: true })
  mkdirSync(path.join(data, 'project'), { recursive: true })
  // The stand-in Claude CLI holds each turn open, so the hold has work to protect.
  const fake = path.join(appRoot, 'perf/send/fake-claude.ts')
  chmodSync(fake, 0o755)
  writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ providers: { 'claude-code': { binary: fake, env: { FAKE_CLAUDE_TURN_MS: '180000' } } } }))
  const daemon = spawn(kokod, ['--data-dir', data, '--port', String(runPort)], { stdio: 'inherit', env: { ...process.env, KOKO_HEADLESS: '1' } })
  const stop = () => daemon.exitCode === null && daemon.kill()
  process.on('exit', stop)
  const deadline = Date.now() + 60_000
  while (!existsSync(path.join(data, 'daemon.port'))) {
    if (daemon.exitCode !== null || Date.now() > deadline) throw new Error('The scratch daemon did not start')
    await Bun.sleep(50)
  }
  const { client, call } = await connect(data, runPort)
  const project = await call('projects.add', { path: path.join(data, 'project'), name: 'Awake demo' })
  const thread = (await call('threads.create', { project_id: project.id, title: 'Long task', provider: { kind: 'claude-code', instance: 'default' } })).id
  await call('threads.send', { thread_id: thread, message_id: crypto.randomUUID(), message: { parts: [{ type: 'text', text: 'Work on this for a while' }] } })
  client.close()
  return thread
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function activity(data: string, runPort: number) {
  const { client, call } = await connect(data, runPort)
  try {
    return await call('daemon.activity', {})
  } finally {
    client.close()
  }
}

async function untilStatus(data: string, runPort: number, wanted: string[], ms = 15_000) {
  const deadline = Date.now() + ms
  let last: any
  while (Date.now() < deadline) {
    last = await activity(data, runPort)
    if (wanted.includes(last.keep_awake)) return last
    await Bun.sleep(250)
  }
  throw new Error(`keep_awake never became ${wanted.join('|')}; last activity: ${JSON.stringify(last)}`)
}

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${variant}`)
  const runPort = port + (variant === 'light' ? 1 : 0)
  await seed(data, runPort)
  const before = await untilStatus(data, runPort, ['released', 'unsupported'])
  assert.equal(before.running_threads, 1, 'the seeded turn is running')
  if (before.keep_awake === 'released') assert.ok(true, 'off by default: no hold while a turn runs')
  const f = await launch(path.join(appRoot, 'src/main.tsx'), {
    KOKO_APPEARANCE: variant,
    KOKO_DATA_DIR: data,
    KOKOD: kokod,
    KOKO_CLIENT_CONFIG_DIR: path.join(data, 'client'),
    KOKO_GPUIX_CREDENTIALS_DIR: path.join(data, 'credentials'),
    KOKO_GPUIX_ENVIRONMENT: 'local',
    KOKO_URL: '',
    KOKO_TOKEN: '',
    KOKO_HEADLESS: '1',
    KOKO_REDUCED_MOTION: '1',
  })
  try {
    await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 90_000 })
    await f.app.getByTestId('rail-settings').click()
    await f.app.getByTestId('settings-tab-background').waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId('settings-tab-background').click()
    await waitForPainted(f.app, 'Keep awake while working', 30_000)
    // The row sits below the fold; wheel until the switch is on screen (a positive delta scrolls up).
    await f.app.getByTestId('keep-awake-switch').waitFor({ timeoutMs: 10_000 })
    for (let i = 0; i < 40; i++) {
      const b = await f.app.getByTestId('keep-awake-switch').bounds().catch(() => null)
      if (b && Math.abs(b.y - 640) < 40) break
      await f.app.mouse.wheel({ x: 900, y: 500 }, 0, !b ? -300 : -Math.max(-300, Math.min(300, b.y - 640)))
      await Bun.sleep(80)
    }
    await Bun.sleep(800)
    const offText = await painted(f)
    assert.ok(offText.includes('Uses more battery'), 'the row explains the battery cost')
    assert.ok(offText.includes('sleep you ask for still works'), 'the row promises user sleep still works')
    await capture(f, path.join(out, `keep-awake-off-${variant}.png`))
    console.log(`shot keep-awake-off-${variant}`)

    await f.app.getByTestId('keep-awake-switch').click()
    const on = await untilStatus(data, runPort, ['held', 'unsupported'])
    console.log(`keep_awake while on and running: ${on.keep_awake}`)
    await waitForPainted(f.app, on.keep_awake === 'held' ? 'Holding it awake now.' : 'Not available on this computer.', 15_000)
    await Bun.sleep(2500)
    const onText = await painted(f)
    if (on.keep_awake === 'held') assert.ok(onText.includes('Holding it awake now.'), 'the row reports the hold')
    else assert.ok(onText.includes('Not available on this computer.'), 'the row honestly reports no assertion here')
    await capture(f, path.join(out, `keep-awake-on-${variant}.png`))
    console.log(`shot keep-awake-on-${variant}`)

    await f.app.getByTestId('keep-awake-switch').click()
    const off = await untilStatus(data, runPort, ['released'])
    console.log(`keep_awake after turning off: ${off.keep_awake}`)
    console.log('DIAGNOSTICS TAIL:\n' + f.diagnostics().slice(-1500))
  } catch (error) {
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
