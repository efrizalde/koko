/**
 * Evidence captures for #290 (selection actions): a scratch daemon with one
 * settled thread and one chat started from a selection in it, then the bar on
 * a user message and on the answer, the right-click message menu, the
 * new-chat dialog, the citation comment editor, and the source line.
 *
 *   bun scripts/selection-actions-shots.ts --kokod <path> --out <dir> [--port 4510]
 *
 * Writes `toolbar-user-<variant>.png`, `toolbar-assistant-<variant>.png`,
 * `message-menu-<variant>.png`, `new-chat-dialog-<variant>.png`,
 * `comment-editor-<variant>.png`, and `source-line-<variant>.png` at
 * 1280x820, asserting the painted labels along the way.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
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
const port = Number(arg('port', '4510'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
mkdirSync(out, { recursive: true })

const USER_TEXT = 'Please use the warm cache for the parser run and keep the cold path as a fallback.'
const ANSWER_TEXT = 'Done. The parser now reads from the warm cache first, and only falls back to the cold path when the entry is missing or stale.'

async function seed(data: string, seedPort: number): Promise<{ thread: string; child: string }> {
  rmSync(data, { recursive: true, force: true })
  mkdirSync(path.join(data, 'project'), { recursive: true })
  // A git project, so the new-chat dialog offers Checkout and New worktree.
  execFileSync('git', ['init', '-q', path.join(data, 'project')])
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
  const project = await call('projects.add', { path: path.join(data, 'project'), name: 'Selection demo' })
  const thread = (await call('threads.create', { project_id: project.id, title: 'Warm cache for the parser', provider: { kind: 'claude-code', instance: 'default' } })).id
  const child = (await call('threads.create', { project_id: project.id, title: 'Cache follow-up', provider: { kind: 'claude-code', instance: 'default' } })).id
  client.close()
  const db = new Database(path.join(data, 'state.sqlite'))
  try {
    const insert = db.query('INSERT INTO events(thread_id,turn_id,at,kind,payload) VALUES (?,?,?,?,?)')
    const at = '2026-10-22T00:00:00Z'
    const id = (n: number) => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`
    const events = [
      { kind: 'turn_started', message_id: id(101), message: { parts: [{ type: 'text', text: USER_TEXT }] } },
      { kind: 'assistant_message_completed', message_id: id(102), origin: { kind: 'root' }, text: ANSWER_TEXT, thinking: null },
      { kind: 'turn_completed', stop_reason: 'completed', usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 }, cost_usd: null, duration_ms: 1000, terminal_message_id: id(102) },
    ]
    db.transaction(() => {
      for (const event of events) insert.run(thread, id(100), at, event.kind, JSON.stringify(event))
      const seq = (db.query('SELECT MAX(seq) AS seq FROM events WHERE thread_id=?').get(thread) as { seq: number }).seq
      db.query('UPDATE threads SET last_seq=?,updated_at=? WHERE id=?').run(seq, '2026-10-22T00:02:00Z', thread)
      // The child chat was started from a selection in the answer (seq of the assistant event).
      const answerSeq = (db.query("SELECT seq FROM events WHERE thread_id=? AND kind='assistant_message_completed'").get(thread) as { seq: number }).seq
      db.query('UPDATE threads SET quoted_from=?,updated_at=? WHERE id=?')
        .run(JSON.stringify({ thread_id: thread, seq: answerSeq, role: 'assistant' }), '2026-10-22T00:03:00Z', child)
      const childEvents = [
        { kind: 'turn_started', message_id: id(201), message: { parts: [{ type: 'text', text: "Quoting the assistant's earlier reply:\n> reads from the warm cache first\n\nWhat invalidates an entry?" }] } },
        { kind: 'assistant_message_completed', message_id: id(202), origin: { kind: 'root' }, text: 'A version bump or a stale timestamp invalidates it.', thinking: null },
        { kind: 'turn_completed', stop_reason: 'completed', usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 }, cost_usd: null, duration_ms: 1000, terminal_message_id: id(202) },
      ]
      for (const event of childEvents) insert.run(child, id(200), at, event.kind, JSON.stringify(event))
      const childSeq = (db.query('SELECT MAX(seq) AS seq FROM events WHERE thread_id=?').get(child) as { seq: number }).seq
      db.query('UPDATE threads SET last_seq=? WHERE id=?').run(childSeq, child)
    })()
  } finally {
    db.close()
  }
  return { thread, child }
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

/** Drag across the middle of the painted text `needle`, selecting part of it. */
async function selectIn(f: Fixture, needle: string) {
  const bounds = await f.app.getByText(needle).bounds()
  const y = bounds.y + bounds.height / 2
  await f.app.mouse.drag(
    { x: bounds.x + bounds.width * 0.25, y },
    { x: bounds.x + bounds.width * 0.75, y },
    { steps: 12 },
  )
  await Bun.sleep(500)
}

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-selection-${variant}`)
  const runPort = port + (variant === 'light' ? 1 : 0)
  const { thread, child } = await seed(data, runPort)
  const f = await launch(path.join(appRoot, 'src/main.tsx'), {
    KOKO_APPEARANCE: variant,
    KOKO_WINDOW_SIZE: '1280x820',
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
    await waitForPainted(f.app, 'warm cache first', 60_000)
    await Bun.sleep(800)

    // The bar on the user's own message.
    await selectIn(f, 'warm cache for the parser')
    await f.app.getByTestId('quote-toolbar').waitFor({ timeoutMs: 15_000 })
    let text = await painted(f)
    assert.ok(text.includes('Quote') && text.includes('Note') && text.includes('New chat'), 'bar labels painted')
    await capture(f, path.join(out, `toolbar-user-${variant}.png`))
    console.log(`shot toolbar-user-${variant}`)

    // The bar on the answer, then the new-chat dialog from it.
    await f.app.mouse.click({ x: 640, y: 760 })
    await Bun.sleep(400)
    await selectIn(f, 'reads from the warm cache first')
    await f.app.getByTestId('quote-toolbar').waitFor({ timeoutMs: 15_000 })
    await capture(f, path.join(out, `toolbar-assistant-${variant}.png`))
    console.log(`shot toolbar-assistant-${variant}`)

    // Right-click with the selection up: the menu keeps it.
    const answer = await f.app.getByText('reads from the warm cache first').bounds()
    await f.app.mouse.click({ x: answer.x + answer.width / 2, y: answer.y + answer.height / 2 }, { button: 2 })
    await f.app.getByTestId('message-menu').waitFor({ timeoutMs: 15_000 })
    text = await painted(f)
    assert.ok(text.includes('Copy selection'), 'menu copy takes the selection')
    assert.ok(text.includes('New chat from selection'), 'menu offers new chat')
    await Bun.sleep(500)
    await capture(f, path.join(out, `message-menu-${variant}.png`))
    console.log(`shot message-menu-${variant}`)
    await f.app.getByTestId('app-ready').press('escape')
    await Bun.sleep(400)

    // Select again and open the new-chat dialog.
    await selectIn(f, 'reads from the warm cache first')
    await f.app.getByTestId('new-chat-selection').waitFor({ timeoutMs: 15_000 })
    await f.app.getByTestId('new-chat-selection').click()
    await f.app.getByTestId('new-chat-from-selection').waitFor({ timeoutMs: 15_000 })
    await waitForPainted(f.app, 'Open in chat', 15_000)
    text = await painted(f)
    assert.ok(text.includes('Checkout') && text.includes('New worktree'), 'workspace choice painted')
    await Bun.sleep(600)
    await capture(f, path.join(out, `new-chat-dialog-${variant}.png`))
    console.log(`shot new-chat-dialog-${variant}`)
    await f.app.getByTestId('app-ready').press('escape')
    await Bun.sleep(500)

    // Quote into the composer and open the comment editor.
    await selectIn(f, 'warm cache for the parser')
    await f.app.getByTestId('quote-selection').waitFor({ timeoutMs: 15_000 })
    await f.app.getByTestId('quote-selection').click()
    await f.app.getByTestId('quote-chips').waitFor({ timeoutMs: 15_000 })
    text = await painted(f)
    assert.ok(text.includes('Your message'), 'chip names the user message')
    const tree = (await f.app.call('getTree', {})) as any
    let commentId: string | undefined
    const walk = (node: any) => {
      if (node?.testId?.startsWith('quote-comment-') && !node.testId.startsWith('quote-comment-input')) commentId = node.testId
      node?.children?.forEach(walk)
    }
    walk(tree.tree)
    assert.ok(commentId, 'comment button present')
    await f.app.getByTestId(commentId!).click()
    await waitForPainted(f.app, 'Save', 15_000)
    text = await painted(f)
    assert.ok(text.includes('Save') && text.includes('Send'), 'comment editor actions painted')
    await Bun.sleep(600)
    await capture(f, path.join(out, `comment-editor-${variant}.png`))
    console.log(`shot comment-editor-${variant}`)

    // The source line on the chat started from a selection.
    await f.app.getByTestId(`thread-${child}`).click()
    await waitForPainted(f.app, 'Started from a selection in', 30_000)
    await Bun.sleep(800)
    await capture(f, path.join(out, `source-line-${variant}.png`))
    console.log(`shot source-line-${variant}`)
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
