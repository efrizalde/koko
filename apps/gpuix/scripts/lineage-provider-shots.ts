/**
 * Evidence capture for the lineage list's provider marks: a scratch daemon seeded with a parent, a quote branch and two
 * comparison runs on different harnesses, the real app on the middle thread with the Environment panel open.
 *
 *   bun scripts/lineage-provider-shots.ts --kokod <path> --out <dir> [--port 4497]
 *
 * Writes `lineage-provider-{dark,light}.png`.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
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
const port = Number(arg('port', '4497'))
const appRoot = path.join(import.meta.dir, '..')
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

async function seed(data: string, runPort: number) {
  rmSync(data, { recursive: true, force: true })
  mkdirSync(path.join(data, 'project'), { recursive: true })
  await Bun.$`git init -q ${path.join(data, 'project')}`.quiet()
  const daemon = spawn(kokod, ['--data-dir', data, '--port', String(runPort)], { stdio: 'inherit', env: { ...process.env, KOKO_HEADLESS: '1' } })
  process.on('exit', () => daemon.exitCode === null && daemon.kill())
  const deadline = Date.now() + 60_000
  while (!existsSync(path.join(data, 'daemon.port'))) {
    if (daemon.exitCode !== null || Date.now() > deadline) throw new Error('The scratch daemon did not start')
    await Bun.sleep(50)
  }
  const { client, call } = await connect(data, runPort)
  const project = await call('projects.add', { path: path.join(data, 'project'), name: 'Billing service' })
  const make = (title: string, kind: string, extra: Record<string, unknown> = {}) =>
    call('threads.create', { project_id: project.id, title, provider: { kind, instance: 'default' }, ...extra }).then((t) => t.id as string)
  const root = await make('Plan the billing migration', 'claude-code')
  const group = crypto.randomUUID()
  const owner = await make('Migrate invoices to the new schema', 'codex', { quoted_from: { thread_id: root, seq: 1, role: 'assistant' }, comparison_group_id: group })
  await make('Backfill script for legacy rows', 'claude-code', { quoted_from: { thread_id: owner, seq: 1, role: 'assistant' } })
  await make('Migrate invoices to the new schema', 'cursor', { comparison_group_id: group })
  await make('Migrate invoices to the new schema', 'opencode', { comparison_group_id: group })
  client.close()
  return { owner, daemon }
}

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${variant}`)
  const runPort = port + (variant === 'light' ? 1 : 0)
  const { owner, daemon } = await seed(data, runPort)
  const f = await launch(path.join(appRoot, 'src/main.tsx'), {
    KOKO_APPEARANCE: variant,
    KOKO_DATA_DIR: data,
    KOKOD: kokod,
    KOKO_CLIENT_CONFIG_DIR: path.join(data, 'client'),
    KOKO_GPUIX_CREDENTIALS_DIR: path.join(data, 'credentials'),
    KOKO_GPUIX_ENVIRONMENT: 'local',
    KOKO_GPUIX_THREAD: owner,
    KOKO_URL: '',
    KOKO_TOKEN: '',
    KOKO_HEADLESS: '1',
    KOKO_REDUCED_MOTION: '1',
  })
  try {
    await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 90_000 }).catch(async (e) => {
      await capture(f, path.join(out, `debug-${variant}.png`))
      console.log((await f.app.call('getPaintedText', {})).text.join(' | ').slice(0, 1500))
      throw e
    })
    await f.app.getByTestId('environment-toggle').waitFor({ timeoutMs: 60_000 })
    await f.app.getByTestId('environment-toggle').click()
    await waitForPainted(f.app, 'Lineage', 30_000)
    await waitForPainted(f.app, 'Plan the billing migration', 30_000)
    await waitForPainted(f.app, 'Git actions', 30_000)
    await f.app.getByTestId('environment-lineage-more').click()
    await waitForPainted(f.app, 'Compare', 10_000)
    await f.app.mouse.move({ x: 640, y: 600 })
    await Bun.sleep(1500)
    await capture(f, path.join(out, `lineage-provider-${variant}.png`))
    console.log(`shot lineage-provider-${variant}`)
  } finally {
    await f.close?.()
    daemon.kill()
  }
}

await run('dark')
await run('light')
process.exit(0)
