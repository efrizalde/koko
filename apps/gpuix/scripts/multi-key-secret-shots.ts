/**
 * Evidence captures for a paste holding two recognized keys: a scratch daemon, one project and thread,
 * the real app, and a clipboard paste of two fake keys into the composer.
 *   xvfb-run -a bun scripts/multi-key-secret-shots.ts --kokod <path> --out <dir> --mode after|before [--port 4417]
 * After mode asserts both keys are held ("Looks like 2 API keys."), keeping the first leaves the second
 * held, and its name form opens. Before mode asserts only the first key is held.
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
const mode = arg('mode')
const port = Number(arg('port', '4417'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
mkdirSync(out, { recursive: true })

const rand = (length: number, seed = 5) => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  let x = seed, text = ''
  for (let i = 0; i < length; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; text += alphabet[(x >> 8) % alphabet.length] }
  return text
}
const PASTE = `use sk-ant-api03-${rand(88)} and ghp_${rand(36, 9)} please`

async function seed(data: string, daemonPort: number): Promise<string> {
  rmSync(data, { recursive: true, force: true })
  mkdirSync(path.join(data, 'project'), { recursive: true })
  writeFileSync(path.join(data, 'project', '.gitignore'), '.env.local\n')
  execFileSync('git', ['init', '-q'], { cwd: path.join(data, 'project') })
  const daemon = spawn(kokod, ['--data-dir', data, '--port', String(daemonPort)], { stdio: 'inherit', env: { ...process.env, KOKO_HEADLESS: '1' } })
  const stop = () => daemon.exitCode === null && daemon.kill()
  process.on('exit', stop)
  const deadline = Date.now() + 60_000
  while (!existsSync(path.join(data, 'daemon.port'))) {
    if (daemon.exitCode !== null || Date.now() > deadline) throw new Error('The scratch daemon did not start')
    await Bun.sleep(50)
  }
  const token = readFileSync(path.join(data, 'daemon.token'), 'utf8').trim()
  const client = new KokoClient(
    { url: `ws://127.0.0.1:${daemonPort}/ws`, token },
    { createSocket: (url, auth) => new WebSocket(url, { headers: { origin: 'tauri://localhost', Authorization: `Bearer ${auth}` } } as unknown as string[]) },
  )
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Connection timeout')), 15_000)
    client.onStatus((status) => status === 'open' && (clearTimeout(timer), resolve()))
    client.connect()
  })
  const call = client.call.bind(client) as (method: string, params: unknown) => Promise<any>
  const project = await call('projects.add', { path: path.join(data, 'project'), name: 'Keys demo' })
  const thread = await call('threads.create', { project_id: project.id, title: 'Keys demo', provider: { kind: 'codex', instance: 'default' } })
  client.close()
  return thread.id
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${mode}-${variant}`)
  const threadId = await seed(data, port + (variant === 'light' ? 1 : 0))
  const f = await launch(path.join(appRoot, 'src/main.tsx'), {
    KOKO_APPEARANCE: variant,
    KOKO_DATA_DIR: data,
    KOKOD: kokod,
    KOKO_CLIENT_CONFIG_DIR: path.join(data, 'client'),
    KOKO_GPUIX_CREDENTIALS_DIR: path.join(data, 'credentials'),
    KOKO_GPUIX_ENVIRONMENT: 'local',
    KOKO_GPUIX_THREAD: threadId,
    KOKO_URL: '',
    KOKO_TOKEN: '',
    KOKO_HEADLESS: '1',
    KOKO_REDUCED_MOTION: '1',
  })
  try {
    await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 90_000 })
    await f.app.getByTestId('composer').waitFor({ timeoutMs: 30_000 })
    if ((await painted(f)).includes('Sign in Codex')) {
      await f.app.getByText('Not now').click()
      await Bun.sleep(800)
    }
    await f.app.getByTestId('composer').click()
    // xclip forks a selection owner that inherits stdio; ignore it or the write never returns.
    await new Promise<void>((resolve, reject) => {
      const clip = spawn('xclip', ['-selection', 'clipboard', '-in'], { stdio: ['pipe', 'ignore', 'ignore'] })
      clip.on('error', reject)
      clip.on('exit', () => resolve())
      clip.stdin.end(PASTE)
    })
    await f.app.getByTestId('composer').press(process.platform === 'darwin' ? 'cmd-v' : 'ctrl-v')
    await f.app.getByTestId('secret-catch').waitFor({ timeoutMs: 15_000 })
    await Bun.sleep(700)
    const text = await painted(f)
    if (mode === 'after') assert.ok(text.includes('Looks like 2 API keys.'), `after: both keys held, painted:\n${text.slice(0, 2000)}`)
    else assert.ok(text.includes('Looks like an API key.') && !text.includes('2 API keys'), 'before: only the first key held')
    await capture(f, path.join(out, `${mode}-detected-${variant}.png`))
    console.log(`shot ${mode}-detected-${variant}`)
    if (mode === 'after' && variant === 'dark') {
      // Keeping the first key leaves the second held; its strip and name form follow.
      await f.app.getByTestId('secret-keep').click()
      await waitForPainted(f.app, 'Looks like an API key.', 15_000)
      await Bun.sleep(700)
      await capture(f, path.join(out, `${mode}-second-held-${variant}.png`))
      console.log(`shot ${mode}-second-held-${variant}`)
      await f.app.getByTestId('secret-store').click()
      await f.app.getByTestId('secret-name').waitFor({ timeoutMs: 15_000 })
      await waitForPainted(f.app, 'GITHUB_TOKEN', 15_000)
      await Bun.sleep(700)
      await capture(f, path.join(out, `${mode}-second-name-${variant}.png`))
      console.log(`shot ${mode}-second-name-${variant}`)
    }
  } catch (error) {
    console.error('PAINTED AT FAILURE:\n' + (await painted(f).catch(() => '')).slice(0, 3000))
    console.error(f.diagnostics())
    throw error
  } finally {
    await f.close().catch(() => {})
  }
}

for (const variant of ['dark', 'light'] as const) await run(variant)
console.log('done', mode)
process.exit(0)
