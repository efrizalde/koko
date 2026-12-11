/**
 * Evidence captures for #332 (copy the active surface's link or path): a scratch daemon with one project
 * (a notes.md file) and one thread whose reply links the file. The real app is driven through ⌘⇧C on the
 * chat (thread link), on the file tab (file path), and the palette entry that lists the shortcut.
 *
 *   bun scripts/copy-surface-shots.ts --kokod <path> --out <dir> --mode after|before [--port 4393]
 *
 * After mode asserts the painted confirmation names each kind; before mode asserts no confirmation appears.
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
const mode = arg('mode')
const port = Number(arg('port', '4393'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
const COPY = process.platform === 'darwin' ? 'cmd-shift-c' : 'ctrl-shift-c'
const PALETTE = process.platform === 'darwin' ? 'cmd-k' : 'ctrl-k'
mkdirSync(out, { recursive: true })

const ANSWER = 'The notes live in [notes.md](notes.md) — open them and copy the path from there.'

async function seed(data: string, port: number): Promise<string> {
  rmSync(data, { recursive: true, force: true })
  mkdirSync(path.join(data, 'project'), { recursive: true })
  writeFileSync(path.join(data, 'project', 'notes.md'), '# Release notes\n\nCopy-surface evidence file.\n')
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
  const project = await call('projects.add', { path: path.join(data, 'project'), name: 'Copy demo' })
  const thread = await call('threads.create', { project_id: project.id, title: 'Copy surface demo', provider: { kind: 'codex', instance: 'default' } })
  client.close()
  const db = new Database(path.join(data, 'state.sqlite'))
  try {
    const insert = db.query('INSERT INTO events(thread_id,turn_id,at,kind,payload) VALUES (?,?,?,?,?)')
    const at = '2026-10-22T00:00:00Z'
    const id = (n: number) => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`
    db.transaction(() => {
      const events = [
        { kind: 'turn_started', message_id: id(101), message: { parts: [{ type: 'text', text: 'Where are the notes?' }] } },
        { kind: 'assistant_message_completed', message_id: id(102), origin: { kind: 'root' }, text: ANSWER, thinking: null },
        { kind: 'turn_completed', stop_reason: 'completed', usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 }, cost_usd: null, duration_ms: 1000, terminal_message_id: id(102) },
      ]
      for (const event of events) insert.run(thread.id, id(100), at, event.kind, JSON.stringify(event))
      db.query('UPDATE threads SET last_seq=(SELECT MAX(seq) FROM events WHERE thread_id=?),updated_at=? WHERE id=?').run(thread.id, at, thread.id)
    })()
  } finally {
    db.close()
  }
  return thread.id
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function expectConfirmation(f: Fixture, label: string) {
  if (mode === 'after') {
    await waitForPainted(f.app, `Copied ${label}`, 15_000)
  } else {
    await Bun.sleep(1500)
    const text = await painted(f)
    assert.ok(!text.includes('Copied '), `before: no copy confirmation for ${label}`)
  }
}

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${mode}-${variant}`)
  const threadId = await seed(data, port + (variant === 'light' ? 1 : 0))
  // Open the notes file as an inactive tab beside the chat; the file leg switches to it with ⌘2
  // (a transcript link's text is not a locatable element for the harness).
  writeFileSync(path.join(data, 'gpuix-ui.json'), JSON.stringify({
    'koko.tabs.threads': [],
    'koko.split-view.v2': { version: 2, root: { kind: 'leaf', id: 'main', threadId }, focusedPaneId: 'main', groups: { main: { threadId, tabs: [{ kind: 'chat' }, { kind: 'file', path: 'notes.md', root: 'project' }], active: 'chat', preview: null } } },
  }))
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
    await waitForPainted(f.app, 'The notes live in', 30_000)
    // The seeded harness is not signed in on this VM; its dialog would (correctly) keep the chord for itself.
    if ((await painted(f)).includes('Sign in Codex')) {
      await f.app.getByText('Not now').click()
      await Bun.sleep(800)
    }
    // Chat surface: the thread link. Window chords go through the root, as the dock checks press them.
    await f.app.getByTestId('composer').click()
    await f.app.getByTestId('app-ready').press(COPY)
    await expectConfirmation(f, 'thread link')
    await Bun.sleep(900)
    await capture(f, path.join(out, `${mode}-chat-${variant}.png`))
    console.log(`shot ${mode}-chat-${variant}`)
    // File tab: switch to the seeded notes.md tab, then copy its path.
    await f.app.getByTestId('app-ready').press(process.platform === 'darwin' ? 'cmd-2' : 'ctrl-2')
    await waitForPainted(f.app, 'Copy-surface evidence file.', 30_000)
    await f.app.getByTestId('app-ready').press(COPY)
    await expectConfirmation(f, 'file path')
    await Bun.sleep(250)
    await capture(f, path.join(out, `${mode}-file-${variant}.png`))
    console.log(`shot ${mode}-file-${variant}`)
    // Discoverability: the palette lists the action with its shortcut.
    if (mode === 'after') {
      await f.app.getByTestId('app-ready').press(PALETTE)
      await waitForPainted(f.app, 'Copy link or path of this surface', 15_000)
      await Bun.sleep(600)
      await capture(f, path.join(out, `${mode}-palette-${variant}.png`))
      console.log(`shot ${mode}-palette-${variant}`)
    }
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
console.log('done', mode)
process.exit(0)
