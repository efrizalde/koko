/**
 * Evidence captures for #307 (thread tags): a scratch daemon with one project
 * and three threads, two of them tagged through `threads.update`. The real
 * app must show the chips on the rows, filter the sidebar when a chip is
 * clicked, and open the inline tag editor from the thread menu.
 *
 *   bun scripts/thread-tags-shots.ts --kokod <path> --out <dir> [--port 4427]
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
const port = Number(arg('port', '4427'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
mkdirSync(out, { recursive: true })

async function seed(data: string, port: number) {
  rmSync(data, { recursive: true, force: true })
  const project = path.join(data, 'project')
  mkdirSync(project, { recursive: true })
  writeFileSync(path.join(project, 'README.md'), '# Tags demo\n')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'pipe' })
  git('init', '-q')
  git('config', 'user.email', 'demo@example.com')
  git('config', 'user.name', 'Demo')
  git('add', '.')
  git('commit', '-qm', 'Demo')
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
  const added = await call('projects.add', { path: project, name: 'Tags demo' })
  const make = (title: string) => call('threads.create', { project_id: added.id, title, provider: { kind: 'codex', instance: 'default' } })
  const urgent = await make('Fix the release blocker')
  const waiting = await make('Review the sidebar polish')
  const plain = await make('Explore a new layout idea')
  const tagged = await call('threads.update', { thread_id: urgent.id, tags: ['urgent', 'release'] })
  assert.deepEqual(tagged.tags, ['urgent', 'release'], 'the daemon stores the tags on the thread')
  assert.equal(tagged.updated_at, urgent.updated_at, 'tagging is not thread activity')
  await call('threads.update', { thread_id: waiting.id, tags: ['waiting', 'review', 'design', 'later'] })
  client.close()
  return { urgent: urgent.id as string, waiting: waiting.id as string, plain: plain.id as string }
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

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
    KOKO_HEADLESS: '1',
    KOKO_REDUCED_MOTION: '1',
  })
  try {
    await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 90_000 })
    await f.app.getByTestId(`thread-${threads.urgent}`).waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId(`tag-chip-${threads.urgent}-urgent`).waitFor({ timeoutMs: 15_000 })
    await f.app.getByTestId(`tag-more-${threads.waiting}`).waitFor({ timeoutMs: 15_000 })
    await Bun.sleep(800)
    for (let i = 0; i < 10 && (await painted(f)).includes('Sign in Codex'); i++) {
      await f.app.getByText('Not now').click()
      await Bun.sleep(800)
    }
    await capture(f, path.join(out, `tag-chips-${variant}.png`))
    console.log(`shot tag-chips-${variant}`)

    // Clicking a chip filters the sidebar to that tag; the summary names it.
    await f.app.getByTestId(`tag-chip-${threads.urgent}-urgent`).click()
    await Bun.sleep(800)
    assert.equal(await f.app.getByTestId(`thread-${threads.plain}`).count(), 0, 'the untagged thread is filtered out')
    assert.equal(await f.app.getByTestId(`thread-${threads.waiting}`).count(), 0, 'the waiting thread is filtered out')
    await waitForPainted(f.app, 'urgent', 15_000)
    await capture(f, path.join(out, `tag-filter-${variant}.png`))
    console.log(`shot tag-filter-${variant}`)

    // The chip again clears the filter; the menu opens the inline editor.
    await f.app.getByTestId(`tag-chip-${threads.urgent}-urgent`).click()
    await f.app.getByTestId(`thread-${threads.plain}`).waitFor({ timeoutMs: 15_000 })
    await f.app.getByTestId(`thread-${threads.plain}`).click({ button: 2 })
    await f.app.getByTestId('thread-menu-tags').waitFor({ timeoutMs: 15_000 })
    await f.app.getByTestId('thread-menu-tags').click()
    await f.app.getByTestId(`tags-${threads.plain}`).waitFor({ timeoutMs: 15_000 })
    await f.app.getByTestId(`tags-${threads.plain}`).fill('experiment, later')
    await Bun.sleep(600)
    await capture(f, path.join(out, `tag-editor-${variant}.png`))
    console.log(`shot tag-editor-${variant}`)
    await f.app.getByTestId(`tags-${threads.plain}`).press('enter')
    await f.app.getByTestId(`tag-chip-${threads.plain}-experiment`).waitFor({ timeoutMs: 15_000 })
    console.log(`editor saved the tags (${variant})`)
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
