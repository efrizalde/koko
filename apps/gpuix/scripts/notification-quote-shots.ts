/**
 * Evidence captures for #335 (done notifications quote the reply's first line): a scratch daemon with two
 * idle threads, the app viewing the second, then a real send to the first thread whose turn finishes while
 * it is off screen. Run against this checkout for "after" and the main checkout for "before":
 *
 *   bun scripts/notification-quote-shots.ts --kokod <path> --out <dir> --mode after|before [--port 4491]
 *
 * Writes `<mode>-toast-<dark|light>.png` and asserts the painted toast (after: quotes the reply's first
 * line; before: the generic "Finished working").
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
const mode = arg('mode')
const port = Number(arg('port', '4491'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
mkdirSync(out, { recursive: true })

const FIRST = 'Login fix'
const SECOND = 'Release notes'
const SEEDED = 'Seeded answer for the login thread.'
const SENTENCE = 'The login bug is fixed and all tests pass.'

async function seed(data: string, port: number): Promise<{ first: string; second: string }> {
  rmSync(data, { recursive: true, force: true })
  mkdirSync(path.join(data, 'project'), { recursive: true })
  // The stand-in Claude CLI answers each prompt with "Done: <prompt>", so the sent sentence becomes the reply.
  const fake = path.join(appRoot, 'perf/send/fake-claude.ts')
  chmodSync(fake, 0o755)
  writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ providers: { 'claude-code': { binary: fake, env: { FAKE_CLAUDE_TURN_MS: '300' } } } }))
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
  const project = await call('projects.add', { path: path.join(data, 'project'), name: 'Quote demo' })
  const provider = { kind: 'claude-code', instance: 'default' }
  const second = (await call('threads.create', { project_id: project.id, title: SECOND, provider })).id
  const first = (await call('threads.create', { project_id: project.id, title: FIRST, provider })).id
  client.close()
  const db = new Database(path.join(data, 'state.sqlite'))
  try {
    const insert = db.query('INSERT INTO events(thread_id,turn_id,at,kind,payload) VALUES (?,?,?,?,?)')
    const at = '2026-10-22T00:00:00Z'
    const id = (n: number) => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`
    db.transaction(() => {
      const events = [
        { kind: 'turn_started', message_id: id(101), message: { parts: [{ type: 'text', text: 'Fix the login bug' }] } },
        { kind: 'assistant_message_completed', message_id: id(102), origin: { kind: 'root' }, text: SEEDED, thinking: null },
        { kind: 'turn_completed', stop_reason: 'completed', usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 }, cost_usd: null, duration_ms: 1000, terminal_message_id: id(102) },
      ]
      for (const event of events) insert.run(first, id(100), at, event.kind, JSON.stringify(event))
      db.query('UPDATE threads SET last_seq=(SELECT MAX(seq) FROM events WHERE thread_id=?),updated_at=? WHERE id=?').run(first, '2026-10-22T00:02:00Z', first)
      db.query('UPDATE threads SET updated_at=? WHERE id=?').run('2026-10-22T00:01:00Z', second)
    })()
  } finally {
    db.close()
  }
  return { first, second }
}

async function sendTo(data: string, port: number, threadId: string) {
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
  await call('threads.send', {
    thread_id: threadId,
    message_id: crypto.randomUUID(),
    message: { parts: [{ type: 'text', text: SENTENCE }] },
  })
  client.close()
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${mode}-${variant}`)
  const runPort = port + (variant === 'light' ? 1 : 0)
  const threads = await seed(data, runPort)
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
    KOKO_DEBUG_NOTIFICATIONS: '1',
  })
  try {
    await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 90_000 })
    // View the second thread so the first thread's finished turn announces by toast.
    await f.app.getByTestId(`thread-${threads.second}`).waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId(`thread-${threads.second}`).click()
    await Bun.sleep(2500)
    await sendTo(data, runPort, threads.first)
    if (mode === 'after') {
      await waitForPainted(f.app, 'login bug is fixed', 120_000)
      const text = await painted(f)
      assert.ok(!text.includes('Finished working'), 'after: the toast quotes the reply instead of the generic line')
    } else {
      await waitForPainted(f.app, 'Finished working', 120_000)
    }
    // Let the toast's entrance motion settle so the capture is crisp (it lasts 6 s).
    await Bun.sleep(1800)
    await capture(f, path.join(out, `${mode}-toast-${variant}.png`))
    console.log(`shot ${mode}-toast-${variant}`)
    console.log('DIAGNOSTICS TAIL:\n' + f.diagnostics().slice(-1500))
  } catch (error) {
    console.error(f.diagnostics())
    throw error
  } finally {
    await f.close().catch(() => {})
  }
}

const variants = (process.env.SHOT_VARIANTS?.split(',') ?? ['dark', 'light']) as ('dark' | 'light')[]
for (const variant of variants) await run(variant)
console.log('done', mode)
process.exit(0)
