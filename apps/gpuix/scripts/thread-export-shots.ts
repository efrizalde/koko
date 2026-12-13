/**
 * Evidence captures for #289 (export a thread as a ZIP): a scratch daemon with one thread that has an
 * attachment on disk and one missing, the app viewing it, then the header actions menu and the export
 * dialog once the archive is built.
 *
 *   bun scripts/thread-export-shots.ts --kokod <path> --out <dir> [--port 4495]
 *
 * Writes `export-menu-<dark|light>.png` and `export-dialog-<dark|light>.png`, asserting the painted
 * menu item and the dialog summary.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Database } from 'bun:sqlite'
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

const TITLE = 'Fix the parser'

async function seed(data: string, seedPort: number): Promise<string> {
  rmSync(data, { recursive: true, force: true })
  mkdirSync(path.join(data, 'project'), { recursive: true })
  mkdirSync(path.join(data, 'assets'), { recursive: true })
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
  const project = await call('projects.add', { path: path.join(data, 'project'), name: 'Export demo' })
  const thread = (await call('threads.create', { project_id: project.id, title: TITLE, provider: { kind: 'claude-code', instance: 'default' } })).id
  client.close()
  // One attachment present on disk, one gone: the dialog summary must say both.
  const present = '00000000-0000-4000-a000-000000000201'
  const missing = '00000000-0000-4000-a000-000000000202'
  writeFileSync(path.join(data, 'assets', present), 'parser notes body')
  const db = new Database(path.join(data, 'state.sqlite'))
  try {
    const insert = db.query('INSERT INTO events(thread_id,turn_id,at,kind,payload) VALUES (?,?,?,?,?)')
    const at = '2026-10-22T00:00:00Z'
    const id = (n: number) => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`
    const events = [
      {
        kind: 'turn_started',
        message_id: id(101),
        message: {
          parts: [
            { type: 'text', text: 'The parser drops trailing commas. Notes attached.' },
            { type: 'attachment', asset_id: present, name: 'notes.txt', media_type: 'text/plain', size: 17 },
            { type: 'attachment', asset_id: missing, name: 'trace.log', media_type: 'text/plain', size: 99 },
          ],
        },
      },
      { kind: 'assistant_message_completed', message_id: id(102), origin: { kind: 'root' }, text: 'Fixed: the lexer now accepts a trailing comma in argument lists.', thinking: null },
      { kind: 'turn_completed', stop_reason: 'completed', usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 }, cost_usd: null, duration_ms: 1000, terminal_message_id: id(102) },
    ]
    db.transaction(() => {
      for (const event of events) insert.run(thread, id(100), at, event.kind, JSON.stringify(event))
      db.query('UPDATE threads SET last_seq=(SELECT MAX(seq) FROM events WHERE thread_id=?),updated_at=? WHERE id=?').run(thread, '2026-10-22T00:02:00Z', thread)
    })()
  } finally {
    db.close()
  }
  return thread
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-export-${variant}`)
  const runPort = port + (variant === 'light' ? 1 : 0)
  const thread = await seed(data, runPort)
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
    await f.app.getByTestId(`thread-${thread}`).waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId(`thread-${thread}`).click()
    await waitForPainted(f.app, 'trailing comma', 60_000)
    await f.app.getByTestId('thread-actions').click()
    await waitForPainted(f.app, 'Export thread', 30_000)
    await Bun.sleep(600)
    await capture(f, path.join(out, `export-menu-${variant}.png`))
    console.log(`shot export-menu-${variant}`)
    await f.app.getByTestId('header-export').click()
    await waitForPainted(f.app, 'attachment included', 60_000)
    const text = await painted(f)
    assert.ok(text.includes('Fix the parser.zip'), 'dialog names the archive')
    assert.ok(text.includes('1 attachment included'), 'dialog counts included attachments')
    assert.ok(text.includes('1 listed by name only'), 'dialog counts listed attachments')
    await Bun.sleep(600)
    await capture(f, path.join(out, `export-dialog-${variant}.png`))
    console.log(`shot export-dialog-${variant}`)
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
