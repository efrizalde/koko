/**
 * Evidence captures for #283 (What's new + release history): a scratch
 * daemon with one project, the real app launched with KOKO_WHATS_NEW=force.
 * Captures the dialog, follows its Release history action into Settings ›
 * About, and expands the newest release there.
 *
 *   bun scripts/whats-new-shots.ts --kokod <path> --out <dir> [--port 4497]
 *
 * Writes whats-new-<variant>.png, release-history-<variant>.png and
 * release-history-expanded-<variant>.png at 1280x820.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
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
const port = Number(arg('port', '4497'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
mkdirSync(out, { recursive: true })

async function seed(data: string, runPort: number) {
  rmSync(data, { recursive: true, force: true })
  mkdirSync(path.join(data, 'project'), { recursive: true })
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
  const project = await call('projects.add', { path: path.join(data, 'project'), name: 'Demo' })
  await call('threads.create', { project_id: project.id, title: 'Hello', provider: { kind: 'claude-code', instance: 'default' } })
  client.close()
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${variant}`)
  const runPort = port + (variant === 'light' ? 1 : 0)
  await seed(data, runPort)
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
    KOKO_WINDOW_SIZE: '1280x820',
    KOKO_WHATS_NEW: 'force',
    KOKO_DISABLE_UPDATES: '1',
  })
  try {
    await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 90_000 })
    await f.app.getByTestId('whats-new').waitFor({ timeoutMs: 30_000 })
    await waitForPainted(f.app, 'is here', 30_000)
    const dialog = await painted(f)
    assert.ok(dialog.includes('What’s new'), 'the eyebrow paints')
    assert.ok(dialog.includes('Done'), 'the primary action paints')
    await Bun.sleep(600)
    await capture(f, path.join(out, `whats-new-${variant}.png`))
    console.log(`shot whats-new-${variant}`)

    await f.app.getByTestId('whats-new-history').click()
    await f.app.getByTestId('release-history-0.1.11').waitFor({ timeoutMs: 30_000 })
    await waitForPainted(f.app, 'Release history', 30_000)
    await Bun.sleep(800)
    await capture(f, path.join(out, `release-history-${variant}.png`))
    console.log(`shot release-history-${variant}`)

    await f.app.getByTestId('release-history-0.1.11').click()
    await Bun.sleep(800)
    const history = await painted(f)
    assert.ok(history.includes('Koko 0.1.11'), 'the expanded release paints')
    await capture(f, path.join(out, `release-history-expanded-${variant}.png`))
    console.log(`shot release-history-expanded-${variant}`)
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
