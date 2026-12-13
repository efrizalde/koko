/**
 * Evidence captures for #286 (collapse very long user messages): a scratch
 * daemon with one thread holding a short message, a message exactly at the
 * twelve-line budget, and a thirty-line wall, each with a reply. The real app
 * must clamp only the wall (fade + Show more inside the bubble), leave the
 * other two whole, and expand in place on the toggle.
 *
 *   bun scripts/long-message-shots.ts --kokod <path> --out <dir> [--port 4396]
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
const port = Number(arg('port', '4396'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
mkdirSync(out, { recursive: true })

const SHORT = 'Can you check the release notes draft?'
const EXACT = Array.from({ length: 12 }, (_, i) => `Budget line ${i + 1} of the checklist.`).join('\n')
const WALL = [
  'Here is the full spec, pasted as-is:',
  ...Array.from({ length: 28 }, (_, i) => `Requirement ${i + 1}: the transcript stays scannable.`),
  'Final requirement: the reply stays in reach.',
].join('\n')

async function seed(data: string, port: number): Promise<string> {
  rmSync(data, { recursive: true, force: true })
  mkdirSync(path.join(data, 'project'), { recursive: true })
  writeFileSync(path.join(data, 'project', 'notes.md'), '# Notes\n')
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
  const project = await call('projects.add', { path: path.join(data, 'project'), name: 'Clamp demo' })
  const thread = await call('threads.create', { project_id: project.id, title: 'Long message clamp', provider: { kind: 'codex', instance: 'default' } })
  client.close()
  const db = new Database(path.join(data, 'state.sqlite'))
  try {
    const insert = db.query('INSERT INTO events(thread_id,turn_id,at,kind,payload) VALUES (?,?,?,?,?)')
    const at = '2026-12-12T00:00:00Z'
    const id = (n: number) => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`
    const turns: [string, string][] = [
      [SHORT, 'Short one noted.'],
      [EXACT, 'Checklist received, all twelve lines.'],
      [WALL, 'Spec received. The reply stays right here under the clamped wall.'],
    ]
    db.transaction(() => {
      turns.forEach(([prompt, reply], i) => {
        const base = 100 + i * 10
        const events = [
          { kind: 'turn_started', message_id: id(base + 1), message: { parts: [{ type: 'text', text: prompt }] } },
          { kind: 'assistant_message_completed', message_id: id(base + 2), origin: { kind: 'root' }, text: reply, thinking: null },
          { kind: 'turn_completed', stop_reason: 'completed', usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 }, cost_usd: null, duration_ms: 1000, terminal_message_id: id(base + 2) },
        ]
        for (const event of events) insert.run(thread.id, id(base), at, event.kind, JSON.stringify(event))
      })
      db.query('UPDATE threads SET last_seq=(SELECT MAX(seq) FROM events WHERE thread_id=?),updated_at=? WHERE id=?').run(thread.id, at, thread.id)
    })()
  } finally {
    db.close()
  }
  return thread.id
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${variant}`)
  const threadId = await seed(data, port + (variant === 'light' ? 1 : 0))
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
    await f.app.getByTestId(`thread-${threadId}`).waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId(`thread-${threadId}`).click()
    await waitForPainted(f.app, 'Spec received.', 30_000)
    // The seeded harness is not signed in on this VM; its dialog can arrive late.
    for (let i = 0; i < 10 && (await painted(f)).includes('Sign in Codex'); i++) {
      await f.app.getByText('Not now').click()
      await Bun.sleep(800)
    }
    // The wall clamps; the short and exactly-at-budget messages stay whole.
    await f.app.getByTestId('user-clamp-toggle').waitFor({ timeoutMs: 15_000 })
    await Bun.sleep(600)
    assert.equal(await f.app.getByTestId('user-clamp-toggle').count(), 1, 'only the wall offers Show more')
    assert.equal(await f.app.getByTestId('user-clamp-toggle').textContent(), 'Show more')
    const clamped = await painted(f)
    // Painted text includes clipped nodes, so the fade/clip itself is judged
    // from the capture; these asserts pin the toggle and the reply's reach.
    assert.ok(clamped.includes('Requirement 1:'), 'the clamped wall shows its first lines')
    assert.ok(clamped.includes('Spec received.'), 'the reply stays in reach under the clamp')
    await capture(f, path.join(out, `clamped-${variant}.png`))
    console.log(`shot clamped-${variant}`)
    // Expanding in place reveals the tail and flips the toggle.
    await f.app.getByTestId('user-clamp-toggle').click()
    await waitForPainted(f.app, 'Final requirement', 15_000)
    assert.equal(await f.app.getByTestId('user-clamp-toggle').textContent(), 'Show less')
    await Bun.sleep(600)
    await capture(f, path.join(out, `expanded-${variant}.png`))
    console.log(`shot expanded-${variant}`)
    // Collapsing again restores the clamp.
    await f.app.getByTestId('user-clamp-toggle').click()
    await Bun.sleep(600)
    assert.equal(await f.app.getByTestId('user-clamp-toggle').textContent(), 'Show more')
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
