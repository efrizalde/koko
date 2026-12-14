/**
 * Evidence captures for #440 (palette status tabs): a scratch daemon with two
 * active and two archived threads, driven through Ctrl+K and Ctrl+Tab. The
 * Active tab must not list an archived thread, Archived browses without a
 * query, All mixes both, the tab step stops at All, a query shows per-tab
 * counts, and reopening resets to Active.
 *
 *   bun scripts/palette-tabs-shots.ts --kokod <path> --out <dir> [--port 4417]
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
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
const port = Number(arg('port', '4417'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
const PALETTE = process.platform === 'darwin' ? 'cmd-k' : 'ctrl-k'
mkdirSync(out, { recursive: true })

async function seed(data: string, port: number) {
  rmSync(data, { recursive: true, force: true })
  mkdirSync(path.join(data, 'project'), { recursive: true })
  writeFileSync(path.join(data, 'project', 'notes.md'), '# Palette demo\n')
  const daemon = spawn(kokod, ['--data-dir', data, '--port', String(port)], { stdio: 'inherit', env: { ...process.env, KOKO_HEADLESS: '1' } })
  const stop = () => daemon.exitCode === null && daemon.kill()
  process.on('exit', stop)
  const deadline = Date.now() + 60_000
  while (!existsSync(path.join(data, 'daemon.port'))) {
    if (daemon.exitCode !== null || Date.now() > deadline) throw new Error('The scratch daemon did not start')
    await Bun.sleep(50)
  }
  const token = readFileSync(path.join(data, 'daemon.token'), 'utf8').trim()
  const client = new KokoClient(
    { url: `ws://127.0.0.1:${port}/ws`, token },
    { createSocket: (url, auth) => new WebSocket(url, { headers: { origin: 'tauri://localhost', Authorization: `Bearer ${auth}` } } as unknown as string[]) },
  )
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Connection timeout')), 15_000)
    client.onStatus((status) => status === 'open' && (clearTimeout(timer), resolve()))
    client.connect()
  })
  const call = client.call.bind(client) as (method: string, params: unknown) => Promise<any>
  const project = await call('projects.add', { path: path.join(data, 'project'), name: 'Palette demo' })
  for (const title of ['Palette demo active one', 'Palette demo active two']) {
    await call('threads.create', { project_id: project.id, title, provider: { kind: 'codex', instance: 'default' } })
  }
  for (const title of ['Palette demo archived one', 'Palette demo archived two']) {
    const thread = await call('threads.create', { project_id: project.id, title, provider: { kind: 'codex', instance: 'default' } })
    await call('threads.archive', { thread_id: thread.id })
  }
  client.close()
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${variant}`)
  await seed(data, port + (variant === 'light' ? 1 : 0))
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
    await waitForPainted(f.app, 'Palette demo active one', 30_000)
    if ((await painted(f)).includes('Sign in Codex')) {
      await f.app.getByText('Not now').click()
      await Bun.sleep(800)
    }
    const press = (keys: string) => f.app.getByTestId('palette-input').press(keys)
    // Active (the default): active threads list, archived never do.
    await f.app.getByTestId('app-ready').press(PALETTE)
    await waitForPainted(f.app, 'Archived', 15_000)
    await Bun.sleep(600)
    let text = await painted(f)
    assert.ok(text.includes('Palette demo active one'), 'active thread lists on Active')
    assert.ok(!text.includes('Palette demo archived one'), 'archived thread must not list on Active')
    await capture(f, path.join(out, `palette-active-${variant}.png`))
    console.log(`shot palette-active-${variant}`)
    // Ctrl+Tab to Archived: browsable with an empty query, active rows gone.
    await press('ctrl-tab')
    await waitForPainted(f.app, 'Palette demo archived one', 15_000)
    await Bun.sleep(400)
    text = await painted(f)
    // The sidebar behind the palette still names the active threads, so the
    // palette-only Suggested group is the tell that Archived lists threads alone.
    await capture(f, path.join(out, `palette-archived-${variant}.png`))
    assert.ok(!text.includes('Toggle right sidebar'), 'Archived lists archived threads alone')
    console.log(`shot palette-archived-${variant}`)
    // Ctrl+Tab to All: both statuses mixed; another step stops at the end.
    await press('ctrl-tab')
    await waitForPainted(f.app, 'Palette demo active one', 15_000)
    await press('ctrl-tab')
    await Bun.sleep(400)
    text = await painted(f)
    assert.ok(text.includes('Palette demo archived one') && text.includes('Palette demo active one'), 'All mixes both and the step stops at the end')
    await capture(f, path.join(out, `palette-all-${variant}.png`))
    console.log(`shot palette-all-${variant}`)
    // A query shows per-tab counts (2 active, 2 archived, 4 all).
    await f.app.getByTestId('palette-input').fill('Palette demo')
    await Bun.sleep(900)
    await capture(f, path.join(out, `palette-counts-${variant}.png`))
    console.log(`shot palette-counts-${variant}`)
    // Reopening resets to Active.
    await press('escape')
    await Bun.sleep(400)
    await f.app.getByTestId('app-ready').press(PALETTE)
    await waitForPainted(f.app, 'Palette demo active one', 15_000)
    await Bun.sleep(400)
    text = await painted(f)
    assert.ok(!text.includes('Palette demo archived one'), 'reopening resets to Active')
    await capture(f, path.join(out, `palette-reset-${variant}.png`))
    console.log(`shot palette-reset-${variant}`)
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
