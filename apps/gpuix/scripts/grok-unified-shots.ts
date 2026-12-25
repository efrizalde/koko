/**
 * Evidence capture for Grok Build as the one provider for Grok and Cursor: a scratch daemon with this computer's own
 * `grok` login, one real Grok chat, then the model picker, the Add account sheet and Settings in the real app.
 *
 *   bun scripts/grok-unified-shots.ts --kokod <path> --out <dir> [--port 4517] [--light] [--no-chat]
 *
 * The chat spends a little Grok usage; `--no-chat` leaves it out.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { capture, launch } from '../native/check-harness.ts'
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
const port = Number(arg('port', '4517'))
const variant = argv.includes('--light') ? 'light' : 'dark'
const data = path.join(out, `scratch-${variant}-${Date.now()}`)
const project = path.join(data, 'project')
mkdirSync(project, { recursive: true })
await Bun.$`git init -q ${project}`.quiet()

const daemon = spawn(kokod, ['--data-dir', data, '--port', String(port)], { stdio: 'ignore', env: { ...process.env, KOKO_HEADLESS: '1' } })
process.on('exit', () => daemon.exitCode === null && daemon.kill())
const until = async (what: string, ready: () => boolean | Promise<boolean>, ms = 60_000) => {
  const deadline = Date.now() + ms
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`)
    await Bun.sleep(100)
  }
}
await until('the scratch daemon', () => existsSync(path.join(data, 'daemon.port')))
const client = new KokoClient(
  { url: `ws://127.0.0.1:${port}/ws`, token: readFileSync(path.join(data, 'daemon.token'), 'utf8').trim() },
  { createSocket: (url, auth) => new WebSocket(url, { headers: { origin: 'tauri://localhost', Authorization: `Bearer ${auth}` } } as unknown as string[]) },
)
client.connect()
let open = false
client.onStatus((status) => { open = status === 'open' })
await until('the connection', () => open)
const call = client.call.bind(client) as (method: string, params: unknown) => Promise<any>

const added = await call('projects.add', { path: project, name: 'Hello service' })
const providers = await call('providers.list', { project_id: added.id })
const list = (providers.providers ?? providers) as any[]
const grok = list.find((p) => p.kind === 'grok-build')
console.log('grok:', JSON.stringify({ available: grok?.available, models: grok?.models?.length, efforts: grok?.supported_efforts, sample: grok?.models?.[1] }).slice(0, 900))
const thread = await call('threads.create', {
  project_id: added.id, title: 'Add a greeting file', provider: { kind: 'grok-build', instance: 'default' },
  model: argv.includes('--no-chat') ? 'grok-4.7' : 'composer-2.5[fast=true]', permission_mode: 'full-access',
  ...(argv.includes('--no-chat') ? {} : { message: { parts: [{ type: 'text', text: 'Note two to-dos with your todo tool: write hello.txt, and check it. Create hello.txt with one friendly line. Then spawn one subagent that runs `echo checked` and reads hello.txt. Finish with one short sentence.' }] } }),
})
if (!argv.includes('--no-chat')) {
  await until('the Grok turn', async () => {
    const now = (await call('threads.list', { project_id: added.id })).threads?.find((t: any) => t.id === thread.id) ?? (await call('threads.get', { thread_id: thread.id })).thread
    return now && now.status !== 'running' && now.status !== 'queued'
  }, 150_000).catch((error) => console.log(String(error)))
}
client.close()

const f = await launch(path.join(import.meta.dir, '../src/main.tsx'), {
  KOKO_APPEARANCE: variant, KOKO_DATA_DIR: data, KOKOD: kokod,
  KOKO_CLIENT_CONFIG_DIR: path.join(data, 'client'), KOKO_GPUIX_CREDENTIALS_DIR: path.join(data, 'credentials'),
  KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_GPUIX_THREAD: thread.id, KOKO_URL: '', KOKO_TOKEN: '', KOKO_HEADLESS: '1', KOKO_REDUCED_MOTION: '1',
})
const shot = async (name: string) => { for (let i = 0; i < 20; i++) { await f.app.clock.fastForward(50); await Bun.sleep(50) } /* enter motion runs on the driven clock once anything has waited on it */ await capture(f, path.join(out, `${name}-${variant}.png`)); console.log(`shot ${name}-${variant}`) }
const step = async (name: string, run: () => Promise<unknown>) => { try { await run() } catch (error) { console.log(`${name}: ${String(error).slice(0, 300)}`); await shot(`debug-${name}`) } }
try {
  await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 90_000 })
  await step('chat', async () => { await Bun.sleep(3000); await shot('grok-chat') })
  await step('models', async () => {
    await f.app.getByTestId('model-picker').click()
    await f.app.getByTestId('model-picker-panel').waitFor({ timeoutMs: 15_000 })
    await waitForPainted(f.app, 'Grok 4.6', 60_000)
    await shot('grok-models')
    await f.app.getByTestId('model-search').press('escape')
  })
  await step('accounts', async () => {
    await f.app.getByTestId('rail-settings').click()
    await f.app.getByTestId('settings-tab-accounts').waitFor({ timeoutMs: 15_000 })
    await f.app.getByTestId('settings-tab-accounts').click()
    await waitForPainted(f.app, 'Add account', 20_000)
    await Bun.sleep(4000)
    await shot('grok-accounts')
    await f.app.getByTestId('account-add').click()
    await f.app.getByTestId('account-provider-grok-build').waitFor({ timeoutMs: 15_000 })
    await shot('grok-add-account')
  })
} finally {
  await f.close?.()
  daemon.kill()
}
process.exit(0)
