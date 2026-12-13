/**
 * Evidence captures for #285 (favorites remember effort): a scratch daemon
 * with the stand-in Claude CLI, a seeded favorite carrying a stored effort,
 * and the real app's model picker. Asserts the favorite row shows the stored
 * effort in the Favorites view and that selecting it applies the effort to
 * the composer trigger.
 *
 *   bun scripts/favorite-effort-shots.ts --kokod <path> --out <dir> [--port 4497]
 *
 * Writes `favorite-effort-{favorites,applied}-{dark,light}.png`.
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
const port = Number(arg('port', '4497'))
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

async function seed(data: string, runPort: number): Promise<{ modelId: string; displayName: string }> {
  rmSync(data, { recursive: true, force: true })
  mkdirSync(path.join(data, 'project'), { recursive: true })
  const fake = path.join(appRoot, 'perf/send/fake-claude.ts')
  chmodSync(fake, 0o755)
  writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ providers: { 'claude-code': { binary: fake } } }))
  const daemon = spawn(kokod, ['--data-dir', data, '--port', String(runPort)], { stdio: 'inherit', env: { ...process.env, KOKO_HEADLESS: '1' } })
  const stop = () => daemon.exitCode === null && daemon.kill()
  process.on('exit', stop)
  const deadline = Date.now() + 60_000
  while (!existsSync(path.join(data, 'daemon.port'))) {
    if (daemon.exitCode !== null || Date.now() > deadline) throw new Error('The scratch daemon did not start')
    await Bun.sleep(50)
  }
  const { client, call } = await connect(data, runPort)
  const project = await call('projects.add', { path: path.join(data, 'project'), name: 'Favorite demo' })
  await call('threads.create', { project_id: project.id, title: 'Pick a favorite', provider: { kind: 'claude-code', instance: 'default' } })
  const { providers } = await call('providers.list', {})
  const claude = providers.find((item: any) => item.kind === 'claude-code')
  const model = (claude?.models ?? []).find((item: any) => !item.is_default && (item.efforts ?? []).includes('high'))
  assert.ok(model, `a non-default model offering high effort exists: ${JSON.stringify(claude?.models?.map((m: any) => [m.id, m.efforts]))}`)
  const fallback = (claude?.models ?? []).find((item: any) => item.id !== model.id && (item.efforts ?? []).includes('low'))
  client.close()
  // Seed the favorite with its stored effort, as a previous star left it.
  // The draft starts on another model at low effort, so applying the
  // favorite visibly changes both.
  writeFileSync(path.join(data, 'gpuix-ui.json'), JSON.stringify({
    'koko.composer.choices': {
      draft: {
        mode: null,
        provider: { kind: 'claude-code', instance: 'default' },
        models: fallback ? { 'claude-code': { model: fallback.id, effort: 'low' } } : {},
        worktree: null,
        baseBranch: null,
      },
      favorites: [{ kind: 'claude-code', id: model.id, effort: 'high' }],
      recents: {},
    },
  }))
  return { modelId: model.id, displayName: model.display_name }
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${variant}`)
  const runPort = port + (variant === 'light' ? 1 : 0)
  const { modelId, displayName } = await seed(data, runPort)
  console.log(`favorite model: ${displayName} (${modelId})`)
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
    await f.app.getByTestId('model-picker').waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId('model-picker').click()
    await f.app.getByTestId('model-search').waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId('model-tab-starred').click()
    await waitForPainted(f.app, 'Search favorites', 15_000)
    await Bun.sleep(800)
    const favoritesText = await painted(f)
    assert.ok(favoritesText.includes(displayName), 'the favorite row is listed')
    assert.ok(favoritesText.includes('High'), `the row shows its stored effort; painted:\n${favoritesText.slice(-800)}`)
    await capture(f, path.join(out, `favorite-effort-favorites-${variant}.png`))
    console.log(`shot favorite-effort-favorites-${variant}`)

    await f.app.getByTestId(`model-row-${modelId}`).click()
    await Bun.sleep(1200)
    const appliedText = await painted(f)
    assert.ok(appliedText.includes(displayName), 'the trigger names the picked favorite')
    assert.ok(appliedText.includes('High'), `the trigger shows the restored effort; painted:\n${appliedText.slice(-800)}`)
    await capture(f, path.join(out, `favorite-effort-applied-${variant}.png`))
    console.log(`shot favorite-effort-applied-${variant}`)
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
