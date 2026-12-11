/**
 * Evidence captures for #256 (send-and-advance): a scratch daemon with three idle threads in one project, then
 * the real app driven through the advance chord twice — send-and-next from the first thread, background start
 * from the new-chat draft. Run against this checkout for "after" and the main checkout for "before":
 *
 *   bun scripts/send-advance-shots.ts --kokod <path> --out <dir> --mode after|before [--port 4391]
 *
 * Writes `<mode>-advance-<dark|light>.png` and `<mode>-background-<dark|light>.png` and asserts the painted
 * result each time (after: landed on the next thread / stayed on the draft with the background note; before:
 * stayed on the sent thread / switched to the new thread).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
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
const port = Number(arg('port', '4391'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
const SEND = process.platform === 'darwin' ? 'cmd-enter' : 'ctrl-enter'
const NEW = process.platform === 'darwin' ? 'cmd-n' : 'ctrl-n'
mkdirSync(out, { recursive: true })

const TITLES = ['First thread', 'Second thread', 'Third thread'] as const
const ANSWERS: Record<string, string> = {
  'First thread': 'First answer: the sidebar order starts here.',
  'Second thread': 'Second answer: advancing lands on this thread.',
  'Third thread': 'Third answer: the last stop before a fresh draft.',
}

async function seed(data: string, port: number): Promise<string[]> {
  rmSync(data, { recursive: true, force: true })
  mkdirSync(path.join(data, 'project'), { recursive: true })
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
  const project = await call('projects.add', { path: path.join(data, 'project'), name: 'Advance demo' })
  // Codex is the harness this VM actually has; seeding an absent one makes the follow-up send fail and its
  // failure toast steals the background leg's Enter press.
  const provider = { kind: 'codex', instance: 'default' }
  // Created last-to-first so the sidebar (most recent first) reads First, Second, Third.
  const ids: Record<string, string> = {}
  for (const title of [...TITLES].reverse()) {
    ids[title] = (await call('threads.create', { project_id: project.id, title, provider })).id
  }
  client.close()
  const db = new Database(path.join(data, 'state.sqlite'))
  try {
    const insert = db.query('INSERT INTO events(thread_id,turn_id,at,kind,payload) VALUES (?,?,?,?,?)')
    const at = '2026-10-22T00:00:00Z'
    const id = (n: number) => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`
    db.transaction(() => {
      TITLES.forEach((title, i) => {
        const base = 100 + i * 10
        const events = [
          { kind: 'turn_started', message_id: id(base + 1), message: { parts: [{ type: 'text', text: `Question for ${title.toLowerCase()}` }] } },
          { kind: 'assistant_message_completed', message_id: id(base + 2), origin: { kind: 'root' }, text: ANSWERS[title], thinking: null },
          { kind: 'turn_completed', stop_reason: 'completed', usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 }, cost_usd: null, duration_ms: 1000, terminal_message_id: id(base + 2) },
        ]
        for (const event of events) insert.run(ids[title]!, id(base), at, event.kind, JSON.stringify(event))
        // Distinct recency per thread, so the sidebar order is First, Second, Third regardless of tie-breaks.
        const updated = `2026-10-22T00:0${3 - i}:00Z`
        db.query('UPDATE threads SET last_seq=(SELECT MAX(seq) FROM events WHERE thread_id=?),updated_at=? WHERE id=?').run(ids[title]!, updated, ids[title]!)
      })
    })()
  } finally {
    db.close()
  }
  return TITLES.map((title) => ids[title]!)
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${mode}-${variant}`)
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
    // No KOKO_GPUIX_THREAD pin: loadLists re-selects the pinned thread on every refresh while a draft is
    // open, which would yank the background leg back to the first thread. Click the row instead.
  })
  try {
    await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 90_000 })
    // Boot may already open the first thread (its title then matches twice). Click its row until its answer
    // paints; a click that lands before the lists load simply retries.
    await f.app.getByTestId(`thread-${threads[0]}`).waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId(`thread-${threads[0]}`).click()
    await waitForPainted(f.app, ANSWERS['First thread'], 30_000)
    // Send-and-next from the first (idle) thread.
    await f.app.getByTestId('composer').fill('Follow up on the first thread')
    await f.app.getByTestId('composer').press(SEND)
    await Bun.sleep(3000)
    console.log('PAINTED AFTER SEND:\n' + (await painted(f)).slice(0, 2000))
    console.log('DIAGNOSTICS TAIL:\n' + f.diagnostics().slice(-3000))
    if (mode === 'after') {
      await waitForPainted(f.app, ANSWERS['Second thread'], 30_000)
      const text = await painted(f)
      assert.ok(!text.includes('Follow up on the first thread'), 'the follow-up left with the first thread')
    } else {
      await waitForPainted(f.app, 'Follow up on the first thread', 30_000)
      const text = await painted(f)
      assert.ok(text.includes(ANSWERS['First thread']), 'before: still on the first thread')
    }
    await Bun.sleep(1200)
    await capture(f, path.join(out, `${mode}-advance-${variant}.png`))
    console.log(`shot ${mode}-advance-${variant}`)
    // Background start from the new-chat draft.
    await f.app.getByTestId('app-ready').press(NEW)
    await waitForPainted(f.app, 'work in', 15_000)
    await f.app.getByTestId('composer').fill('Kick off a background chat')
    await f.app.getByTestId('composer').press(SEND)
    if (mode === 'after') {
      try {
        await waitForPainted(f.app, 'Started in the background', 30_000)
      } catch (error) {
        console.log('PAINTED AT BACKGROUND FAILURE:\n' + (await painted(f)).slice(0, 3000))
        await capture(f, path.join(out, `debug-background-fail-${variant}.png`))
        throw error
      }
      const text = await painted(f)
      assert.ok(text.includes('Kick off a background chat'), 'the started chat is listed in the sidebar')
    } else {
      // Before: the send switches to the new thread's page; its prompt bubble shows there.
      await waitForPainted(f.app, 'Kick off a background chat', 30_000)
      await Bun.sleep(1500)
    }
    await Bun.sleep(1200)
    await capture(f, path.join(out, `${mode}-background-${variant}.png`))
    console.log(`shot ${mode}-background-${variant}`)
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
