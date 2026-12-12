/**
 * Evidence captures for #281 (cached thread recap): a scratch daemon with one
 * long settled thread and a stand-in Claude CLI whose one-shot answers are a
 * fixed recap. Opens the Recap tab, captures the empty state, generates,
 * captures the fresh recap, sends one more turn, and captures the stale state.
 *
 *   bun scripts/recap-shots.ts --kokod <path> --out <dir> [--port 4495]
 *
 * Writes recap-empty-<variant>.png, recap-fresh-<variant>.png and
 * recap-stale-<variant>.png at 1280x820, asserting the painted freshness
 * label and stale chip along the way.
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
const port = Number(arg('port', '4495'))
const appRoot = path.resolve(arg('app-root', path.join(import.meta.dir, '..')))
mkdirSync(out, { recursive: true })

const TITLE = 'Login redirect fix'
const TURNS = 14

const RECAP = [
  '## Objective',
  'Stop the login redirect loop that sends signed-in users back to the sign-in page, and keep it from regressing.',
  '',
  '## Decisions',
  '- The loop came from a stale session cookie surviving sign-out; the fix clears it in `auth/session.ts` instead of papering over it in the router.',
  '- Redirect targets are validated against an allowlist (`auth/redirects.ts`); anything else falls back to `/`.',
  '- The regression test lives beside the session tests, not in the e2e suite, so it runs on every change.',
  '',
  '## Current state',
  'The fix and its tests are in. The full auth suite passes, and a manual pass through sign-in, sign-out, and a deep link behaves. The change is ready for review.',
  '',
  '## Open items',
  '- Confirm the cookie clear also covers the mobile web view session.',
  '- Decide whether the allowlist should include the marketing site.',
].join('\n')

/** A stand-in `claude` CLI: stream-json turns for sends, fixed text for one-shot prompts. */
function fakeClaude(data: string): string {
  const fake = path.join(data, 'fake-claude.ts')
  writeFileSync(fake, `#!/usr/bin/env bun
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.99 (Claude Code)'); process.exit(0) }
if (args.includes('-p')) {
  const prompt = args[args.length - 1] ?? ''
  if (prompt.startsWith('Write a title')) console.log('Login redirect fix')
  else if (prompt.includes('Write a recap')) console.log(${JSON.stringify(RECAP)})
  else console.log('Notes.')
  process.exit(0)
}
const sessionArg = args.find(a => a.startsWith('--session-id=') || a.startsWith('--resume='))
const session = sessionArg?.split('=')[1] ?? crypto.randomUUID()
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
let bound = false
const reply = (prompt) => {
  if (!bound) { bound = true; write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-fake' }) }
  setTimeout(() => {
    const id = 'msg_' + crypto.randomUUID()
    write({ type: 'assistant', uuid: crypto.randomUUID(), session_id: session, parent_tool_use_id: null, message: { id, role: 'assistant', model: 'claude-fake', content: [{ type: 'text', text: 'Done: ' + prompt.slice(0, 60) }], usage: { input_tokens: 10, output_tokens: 5 } } })
    write({ type: 'result', subtype: 'success', session_id: session, duration_ms: 300, total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 5 }, is_error: false })
  }, 300)
}
let buffer = ''
for await (const chunk of Bun.stdin.stream()) {
  buffer += new TextDecoder().decode(chunk)
  for (let at = buffer.indexOf('\\n'); at >= 0; at = buffer.indexOf('\\n')) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1)
    if (!line.trim()) continue
    const frame = JSON.parse(line)
    if (frame.type === 'control_request') {
      write({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { commands: [], models: [] } } })
    } else if (frame.type === 'user') {
      const content = frame.message?.content
      reply(typeof content === 'string' ? content : (content ?? []).map((b) => b.text ?? '').join(' '))
    }
  }
}
`)
  chmodSync(fake, 0o755)
  return fake
}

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
  return client
}

async function seed(data: string, runPort: number): Promise<string> {
  rmSync(data, { recursive: true, force: true })
  mkdirSync(path.join(data, 'project'), { recursive: true })
  const fake = fakeClaude(data)
  writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ providers: { 'claude-code': { binary: fake } } }))
  const daemon = spawn(kokod, ['--data-dir', data, '--port', String(runPort)], { stdio: 'inherit', env: { ...process.env, KOKO_HEADLESS: '1' } })
  const stop = () => daemon.exitCode === null && daemon.kill()
  process.on('exit', stop)
  const deadline = Date.now() + 60_000
  while (!existsSync(path.join(data, 'daemon.port'))) {
    if (daemon.exitCode !== null || Date.now() > deadline) throw new Error('The scratch daemon did not start')
    await Bun.sleep(50)
  }
  const client = await connect(data, runPort)
  const call = client.call.bind(client) as (method: string, params: unknown) => Promise<any>
  const project = await call('projects.add', { path: path.join(data, 'project'), name: 'Recap demo' })
  const thread = (await call('threads.create', { project_id: project.id, title: TITLE, provider: { kind: 'claude-code', instance: 'default' } })).id as string
  client.close()

  // A long settled thread, seeded straight into the event log.
  const db = new Database(path.join(data, 'state.sqlite'))
  try {
    const insert = db.query('INSERT INTO events(thread_id,turn_id,at,kind,payload) VALUES (?,?,?,?,?)')
    const id = (n: number) => `00000000-0000-4000-a000-${String(n).padStart(12, '0')}`
    const script: [string, string][] = [
      ['Users keep bouncing between the sign-in page and the dashboard. Find the loop.', 'The bounce is a redirect cycle: `/login` sends signed-in users to `/`, and `/` sends them back because the session cookie is stale. Tracing where the cookie survives.'],
      ['Where does the stale cookie come from?', 'Sign-out clears the server session but never expires the cookie, so the next visit presents a dead session id. The fix belongs in `auth/session.ts`.'],
      ['Clear it on sign-out, then.', 'Done: sign-out now expires the cookie, and the session middleware treats an unknown session id as signed out instead of redirecting.'],
      ['Does the deep-link case still work?', 'Mostly. A deep link with a `next` parameter lands correctly, but an unvalidated `next` is an open-redirect risk. Adding an allowlist check.'],
      ['Add the allowlist.', 'Redirect targets now validate against `auth/redirects.ts`; anything off-list falls back to `/`. Covered the protocol-relative and backslash spellings too.'],
      ['Run the auth suite.', 'All 84 auth tests pass. Two router tests needed their fixtures updated for the allowlist.'],
      ['Add a regression test for the loop itself.', 'Added beside the session tests: sign in, sign out, revisit, and assert no redirect cycle. It fails on the old code and passes now.'],
      ['What about the mobile web view session?', 'Not covered yet: the web view keeps its own cookie jar. That is the one open question before this ships.'],
      ['Check the marketing site links.', 'Marketing links pass `next` values that are not on the allowlist yet, so they would fall back to `/`. Needs a product call.'],
      ['Summarize the state for review.', 'Fix, allowlist, and regression test are in; the suite is green. Open: the web view session and the marketing allowlist.'],
      ['Polish the error message for an expired session.', 'The expired-session notice now says what happened and offers sign-in again, instead of the generic failure line.'],
      ['Re-run everything once more.', 'Full suite green, including the new regression test. No other redirect paths changed.'],
      ['Prepare the review notes.', 'Notes drafted: cause, fix, allowlist, test, and the two open items with owners.'],
      ['Final check before I open the PR.', 'Ready. The diff is three files plus tests, and the behavior matches the notes.'],
    ]
    assert.equal(script.length, TURNS)
    db.transaction(() => {
      script.forEach(([request, reply], i) => {
        const at = `2026-12-11T${String(9 + Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 13).padStart(2, '0')}:00Z`
        const turn = id(1000 + i)
        const events = [
          { kind: 'turn_started', message_id: id(2000 + i * 2), message: { parts: [{ type: 'text', text: request }] } },
          { kind: 'assistant_message_completed', message_id: id(2001 + i * 2), origin: { kind: 'root' }, text: reply, thinking: null },
          { kind: 'turn_completed', stop_reason: 'completed', usage: { input_tokens: 120, output_tokens: 80, cache_read_tokens: 0, cache_write_tokens: 0 }, cost_usd: null, duration_ms: 4200, terminal_message_id: id(2001 + i * 2) },
        ]
        for (const event of events) insert.run(thread, turn, at, event.kind, JSON.stringify(event))
      })
      db.query('UPDATE threads SET last_seq=(SELECT MAX(seq) FROM events WHERE thread_id=?),updated_at=? WHERE id=?').run(thread, '2026-12-11T12:00:00Z', thread)
    })()
  } finally {
    db.close()
  }
  return thread
}

async function sendTurn(data: string, runPort: number, threadId: string) {
  const client = await connect(data, runPort)
  const call = client.call.bind(client) as (method: string, params: unknown) => Promise<any>
  await call('threads.send', {
    thread_id: threadId,
    message_id: crypto.randomUUID(),
    message: { parts: [{ type: 'text', text: 'One more thing: check the session cookie flags.' }] },
  })
  client.close()
}

const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function run(variant: 'dark' | 'light') {
  const data = path.join(out, `scratch-${variant}`)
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
    KOKO_WINDOW_SIZE: '1280x820',
  })
  try {
    await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 90_000 })
    await f.app.getByTestId(`thread-${thread}`).waitFor({ timeoutMs: 30_000 })
    await f.app.getByTestId(`thread-${thread}`).click()
    await waitForPainted(f.app, 'Final check before I open the PR.', 60_000)
    // Open the recap from the thread actions menu.
    await f.app.getByTestId('thread-actions').click()
    await f.app.getByTestId('header-recap').waitFor({ timeoutMs: 15_000 })
    await f.app.getByTestId('header-recap').click()
    await f.app.getByTestId('recap-empty').waitFor({ timeoutMs: 30_000 })
    await Bun.sleep(600)
    await capture(f, path.join(out, `recap-empty-${variant}.png`))
    console.log(`shot recap-empty-${variant}`)

    await f.app.getByTestId('recap-empty-generate').click()
    await waitForPainted(f.app, `through turn ${TURNS}`, 90_000)
    await waitForPainted(f.app, 'Open items', 30_000)
    const fresh = await painted(f)
    assert.ok(fresh.includes('Generated'), 'the freshness label paints')
    assert.ok(!fresh.includes('Stale'), 'a fresh recap is not stale')
    assert.ok(fresh.includes('Regenerate'), 'the regenerate action paints')
    await Bun.sleep(600)
    await capture(f, path.join(out, `recap-fresh-${variant}.png`))
    console.log(`shot recap-fresh-${variant}`)

    // A new turn lands; the cached recap stays and turns stale.
    await sendTurn(data, runPort, thread)
    await waitForPainted(f.app, 'Newer turns exist', 90_000)
    const stale = await painted(f)
    assert.ok(stale.includes('Stale'), 'the stale chip paints')
    assert.ok(stale.includes('Objective'), 'the old recap stays readable while stale')
    await Bun.sleep(600)
    await capture(f, path.join(out, `recap-stale-${variant}.png`))
    console.log(`shot recap-stale-${variant}`)
    console.log('DIAGNOSTICS TAIL:\n' + f.diagnostics().slice(-1200))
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
