/**
 * Evidence captures for #1623 (multi-file selection in Changes): a scratch
 * daemon with a git project holding four modified files, two of them
 * staged, so the selected three are a mixed staged and unstaged set.
 * After mode modifier-clicks the first file, shift-clicks the third, and
 * captures the selection bar (subset counts on Stage and Unstage), the
 * discard confirmation, a blocked-discard state and a narrow dock.
 * Before mode captures the same list on the base build.
 *
 *   bun scripts/changes-multi-select-shots.ts --kokod <path> --out <dir> --mode after [--app-root <dir>] [--port 4423]
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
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
const port = Number(arg('port', '4423'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
mkdirSync(out, { recursive: true })

const FILES = ['a.ts', 'b.ts', 'c.ts', 'd.ts']

async function seed(data: string, seedPort: number, blocked = false): Promise<string> {
  rmSync(data, { recursive: true, force: true })
  const project = path.join(data, 'project')
  mkdirSync(project, { recursive: true })
  for (const file of FILES) writeFileSync(path.join(project, file), `export const value = '${file}'\n`)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'pipe' })
  git('init', '-q')
  git('config', 'user.email', 'demo@example.com')
  git('config', 'user.name', 'Demo')
  git('add', '.')
  git('commit', '-qm', 'Files')
  for (const file of FILES) writeFileSync(path.join(project, file), `export const value = '${file} changed'\n`)
  git('add', 'b.ts', 'd.ts')
  if (blocked) writeFileSync(path.join(project, '.git', 'MERGE_HEAD'), `${execFileSync('git', ['rev-parse', 'HEAD'], { cwd: project, encoding: 'utf8' }).trim()}\n`)
  const daemon = spawn(kokod, ['--data-dir', data, '--port', String(seedPort)], { stdio: 'inherit', env: { ...process.env, KOKO_HEADLESS: '1' } })
  const stop = () => daemon.exitCode === null && daemon.kill()
  process.on('exit', stop)
  const deadline = Date.now() + 60_000
  while (!existsSync(path.join(data, 'daemon.port'))) {
    if (daemon.exitCode !== null || Date.now() > deadline) throw new Error('The scratch daemon did not start')
    await Bun.sleep(50)
  }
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
  const added = await call('projects.add', { path: project, name: 'Selection demo' })
  const thread = await call('threads.create', { project_id: added.id, title: 'Shape the commit', provider: { kind: 'codex', instance: 'default' } })
  client.close()
  return thread.id
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function clickWith(f: Fixture, testId: string, modifiers: string) {
  const center = await f.app.getByTestId(testId).center()
  const mouse = f.app.mouse as unknown as { click: (point: unknown, options?: unknown) => Promise<void> }
  await mouse.click(center, { modifiers })
  await Bun.sleep(700)
}

async function run(variant: 'dark' | 'light', extra: 'blocked' | 'narrow' | null = null) {
  const data = path.join(out, `scratch-${mode}-${variant}${extra ? `-${extra}` : ''}`)
  const threadId = await seed(data, port + (variant === 'light' ? 1 : 0) + (extra === 'blocked' ? 2 : extra === 'narrow' ? 3 : 0), extra === 'blocked')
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
    await f.app.getByTestId(`thread-${threadId}`).waitFor({ timeoutMs: 30_000 })
    for (let attempt = 0; ; attempt++) {
      try { await f.app.getByTestId(`thread-${threadId}`).click(); break } catch (error) {
        if (attempt >= 5) throw error
        await Bun.sleep(1000)
      }
    }
    await Bun.sleep(800)
    for (let i = 0; i < 10 && (await painted(f)).includes('Sign in Codex'); i++) {
      await f.app.getByText('Not now').click().catch(() => {})
      await Bun.sleep(800)
    }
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
    await f.app.getByTestId('dock-change-a.ts').waitFor({ timeoutMs: 15_000 })
    await Bun.sleep(800)
    if (mode === 'before') {
      await capture(f, path.join(out, `changes-before-${variant}.png`))
      console.log(`shot changes-before-${variant}`)
      return
    }
    await clickWith(f, 'dock-change-a.ts', 'cmd')
    await clickWith(f, 'dock-change-c.ts', 'shift')
    await f.app.getByTestId('changes-selection-bar').waitFor({ timeoutMs: 15_000 })
    assert.ok((await painted(f)).includes('3 selected'), 'the bar names the selection count')
    assert.ok((await painted(f)).includes('Stage 2'), 'Stage names its subset of the mixed selection')
    assert.ok((await painted(f)).includes('Unstage 1'), 'Unstage names its subset of the mixed selection')
    if (extra === 'blocked') {
      const text = await painted(f)
      assert.equal(text.split('A git merge is in progress').length - 1, 1, 'the blocker prints once, on the Commit row')
      await capture(f, path.join(out, `changes-blocked-${variant}.png`))
      console.log(`shot changes-blocked-${variant}`)
      return
    }
    if (extra === 'narrow') {
      const handle = await f.app.getByTestId('dock-resize').center()
      await f.app.mouse.move(handle)
      await f.app.mouse.down(handle)
      for (let i = 1; i <= 10; i++) await f.app.mouse.move({ x: handle.x + i * 18, y: handle.y }, { pressedButton: 0 })
      await f.app.mouse.up({ x: handle.x + 180, y: handle.y })
      await Bun.sleep(800)
      assert.ok((await painted(f)).includes('3 selected'), 'the bar survives a narrow dock')
      await capture(f, path.join(out, `changes-narrow-${variant}.png`))
      console.log(`shot changes-narrow-${variant}`)
      return
    }
    await f.app.getByTestId('dock-change-d.ts').press('ctrl-space')
    await Bun.sleep(700)
    assert.ok((await painted(f)).includes('4 selected'), 'Ctrl+Space toggles a file into the selection')
    await f.app.getByTestId('dock-change-d.ts').press('ctrl-space')
    await Bun.sleep(700)
    assert.ok((await painted(f)).includes('3 selected'), 'Ctrl+Space toggles it back out')
    await capture(f, path.join(out, `changes-selected-${variant}.png`))
    console.log(`shot changes-selected-${variant}`)
    await f.app.getByTestId('changes-discard-selected').click()
    await Bun.sleep(700)
    assert.ok((await painted(f)).replace(/\s+/g, ' ').includes('Discard 3 files?'), 'the confirmation names the file count')
    await capture(f, path.join(out, `changes-discard-confirm-${variant}.png`))
    console.log(`shot changes-discard-confirm-${variant}`)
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
if (mode === 'after' && !process.env.SHOT_VARIANTS) { await run('dark', 'blocked'); await run('dark', 'narrow') }
console.log('done')
process.exit(0)
