/**
 * Evidence captures for #287 (per-thread diff layout): a scratch daemon with
 * a git project holding one modified file and two threads. One thread chose
 * Side by side (remembered on the thread via `threads.update`); the other
 * has no choice and follows the Settings default (Unified). The real app
 * must show split in the first, unified in the second, a layout menu naming
 * the default, and the default itself in Settings › Appearance.
 *
 *   bun scripts/diff-layout-shots.ts --kokod <path> --out <dir> [--port 4417]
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
const port = Number(arg('port', '4417'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
mkdirSync(out, { recursive: true })

const BEFORE = [
  'export function greeting(name: string) {',
  '  const hello = "Hello"',
  '  const punct = "!"',
  '  return `${hello}, ${name}${punct}`',
  '}',
  '',
  'export function farewell(name: string) {',
  '  return `Goodbye, ${name}.`',
  '}',
  '',
].join('\n')
const AFTER = BEFORE
  .replace('"Hello"', '"Hello there"')
  .replace('`${hello}, ${name}${punct}`', '`${hello}, ${name} ${punct}`')
  .replace('`Goodbye, ${name}.`', '`See you soon, ${name}.`')

async function seed(data: string, port: number): Promise<{ split: string; plain: string }> {
  rmSync(data, { recursive: true, force: true })
  const project = path.join(data, 'project')
  mkdirSync(path.join(project, 'src'), { recursive: true })
  writeFileSync(path.join(project, 'src', 'greeting.ts'), BEFORE)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'pipe' })
  git('init', '-q')
  git('config', 'user.email', 'demo@example.com')
  git('config', 'user.name', 'Demo')
  git('add', '.')
  git('commit', '-qm', 'Greeting')
  writeFileSync(path.join(project, 'src', 'greeting.ts'), AFTER)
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
  const added = await call('projects.add', { path: project, name: 'Layout demo' })
  const plain = await call('threads.create', { project_id: added.id, title: 'Default layout review', provider: { kind: 'codex', instance: 'default' } })
  const split = await call('threads.create', { project_id: added.id, title: 'Side by side review', provider: { kind: 'codex', instance: 'default' } })
  const remembered = await call('threads.update', { thread_id: split.id, diff_layout: 'split' })
  assert.equal(remembered.diff_layout, 'split', 'the daemon remembers the choice on the thread')
  assert.equal(remembered.updated_at, split.updated_at, 'a layout choice is not thread activity')
  client.close()
  return { split: split.id, plain: plain.id }
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function openChanges(f: Fixture) {
  if ((await f.app.getByTestId('dock-tab-changes').count()) === 0) {
    await f.app.getByTestId('dock-toggle').click()
    await f.app.getByTestId('dock-add').waitFor({ timeoutMs: 15_000 })
    await f.app.getByTestId('dock-add').click()
    await f.app.getByTestId('dock-add-changes').waitFor({ timeoutMs: 15_000 })
    await f.app.getByTestId('dock-add-changes').click()
  } else {
    await f.app.getByTestId('dock-tab-changes').click()
  }
  await f.app.getByTestId('diff-source').waitFor({ timeoutMs: 15_000 })
  await f.app.getByTestId('diff-source-uncommitted').click()
  await f.app.getByTestId('dock-change-src/greeting.ts').waitFor({ timeoutMs: 15_000 })
  await f.app.getByTestId('dock-diff-open-all').click()
  await Bun.sleep(600)
  // The diff tab is its own pane: collapse the dock so only it remains, then
  // pick the same source there.
  await f.app.getByTestId('dock-collapse').click()
  await Bun.sleep(600)
  await f.app.getByTestId('diff-source-uncommitted').click()
  await waitForPainted(f.app, 'greeting.ts', 15_000)
  await Bun.sleep(800)
}

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${variant}`)
  const threads = await seed(data, port + (variant === 'light' ? 1 : 0))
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
    await f.app.getByTestId(`thread-${threads.plain}`).waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId(`thread-${threads.plain}`).click()
    await Bun.sleep(800)
    for (let i = 0; i < 10 && (await painted(f)).includes('Sign in Codex'); i++) {
      await f.app.getByText('Not now').click()
      await Bun.sleep(800)
    }
    // No choice on this thread: the Settings default (Unified) applies.
    await openChanges(f)
    await f.app.getByTestId('dock-native-diff-src/greeting.ts').waitFor({ timeoutMs: 15_000 })
    assert.equal(await f.app.getByTestId('dock-split-diff').count(), 0, 'the default thread stays unified')
    await capture(f, path.join(out, `unified-default-${variant}.png`))
    console.log(`shot unified-default-${variant}`)

    // The other thread remembered Side by side; the default did not move it.
    await f.app.getByTestId(`thread-${threads.split}`).click()
    await Bun.sleep(800)
    await openChanges(f)
    await f.app.getByTestId('dock-split-diff').waitFor({ timeoutMs: 15_000 })
    await capture(f, path.join(out, `split-remembered-${variant}.png`))
    console.log(`shot split-remembered-${variant}`)

    // The menu names the default and offers the reset beside the two layouts.
    await f.app.getByTestId('diff-display-menu').click()
    await f.app.getByTestId('layout-default').waitFor({ timeoutMs: 15_000 })
    // The menu paints in a native overlay the addon screenshot does not
    // include; its contents are asserted from painted text instead.
    const menu = await painted(f)
    assert.ok(menu.includes('Layout for this thread'), 'the menu scopes the choice to this thread')
    assert.ok(menu.includes('Default (Unified)'), 'the reset names the current default')
    // Resetting returns this thread to the default at once.
    await f.app.getByTestId('layout-default').click()
    await f.app.getByTestId('dock-native-diff-src/greeting.ts').waitFor({ timeoutMs: 15_000 })
    assert.equal(await f.app.getByTestId('dock-split-diff').count(), 0, 'reset follows the default again')

    // Settings › Appearance holds the default itself. A fresh launch opening
    // Settings first: opening it over the diff tab leaves the sheet unpainted
    // in software rendering.
    await f.close().catch(() => {})
    const g = await launch(path.join(appRoot, 'src/main.tsx'), {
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
    await g.app.getByTestId('app-ready').waitFor({ timeoutMs: 90_000 })
    await g.app.getByTestId('rail-settings').click()
    await g.app.getByTestId('settings-tab-appearance').waitFor({ timeoutMs: 30_000 })
    await g.app.getByTestId('settings-tab-appearance').click()
    await Bun.sleep(1200)
    const inView = async () => {
      if ((await g.app.getByTestId('settings-diff-layout').count()) === 0) return false
      const row = await g.app.getByTestId('settings-diff-layout').bounds().catch(() => null)
      return !!row && row.y > 80 && row.y < 700
    }
    for (let i = 0; i < 30 && !(await inView()); i++) {
      await g.app.mouse.wheel({ x: 800, y: 420 }, 0, -450)
      await Bun.sleep(450)
    }
    assert.ok(await inView(), 'the Diffs section scrolls into view')
    await waitForPainted(g.app, 'Default layout', 15_000)
    await g.app.getByTestId('settings-diff-layout').hover()
    await Bun.sleep(1500)
    await capture(g, path.join(out, `settings-default-${variant}.png`))
    console.log(`shot settings-default-${variant}`)
    } finally {
      await g.close().catch(() => {})
    }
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
