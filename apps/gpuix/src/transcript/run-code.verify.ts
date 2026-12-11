// Run a shell code block in the thread's terminal (#254): a settled reply's bash blocks carry a Run
// action (the Python block does not), a single line runs on the click into a fresh terminal tab, and a
// multi-line block asks first with the exact text. Seeds its own thread into the scratch daemon.
import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DATA_DIR, seed, startDaemon } from '../../visual/fixture.ts'
import { EVIDENCE, launchLive, until } from './live.ts'

const out = process.env.KOKO_VERIFY_OUTPUT ?? `${EVIDENCE}/run-code`
mkdirSync(out, { recursive: true })

const ANSWER = `Two commands to try. First, a single line:

\`\`\`bash
echo run-code-ok
\`\`\`

Then a small script:

\`\`\`bash
echo first-line
echo second-line
\`\`\`

And a Python block, which stays copy-only:

\`\`\`python
print('not a shell command')
\`\`\``

const state = await startDaemon(true)
await seed(state)
const { connect } = await import('../../visual/fixture.ts')
const client = await connect(state)
const { projects } = await client.call('projects.list', {})
const thread = await client.call('threads.create', { project_id: projects[0]!.id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', title: 'Run code block' })
{
  const db = new Database(path.join(DATA_DIR, 'state.sqlite'))
  db.exec('PRAGMA busy_timeout = 5000')
  const turn = randomUUID(), answer = randomUUID()
  const events = [
    { turn, kind: 'turn_started', message_id: randomUUID(), message: { parts: [{ type: 'text', text: 'Show me the commands.' }] } },
    { turn, kind: 'assistant_message_completed', message_id: answer, origin: { kind: 'root' }, text: ANSWER, thinking: null },
    { turn, kind: 'turn_completed', stop_reason: 'completed', usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_write_tokens: 0 }, cost_usd: 0.001, duration_ms: 2000, terminal_message_id: answer },
  ]
  const insert = db.prepare('INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4, ?5)')
  const start = Date.now() - 3600_000
  events.forEach((ev, i) => { const { turn: t, ...payload } = ev; insert.run(thread.id, t, new Date(start + i * 1500).toISOString(), ev.kind, JSON.stringify(payload)) })
  const last = db.query('SELECT max(seq) AS s FROM events WHERE thread_id = ?1').get(thread.id) as { s: number }
  db.prepare('UPDATE threads SET last_seq = ?2, status = ?3 WHERE id = ?1').run(thread.id, last.s ?? 0, 'idle')
  db.close()
}
client.close?.()

const centre = (box: { x: number; y: number; width: number; height: number }) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 })

for (const theme of ['dark', 'light'] as const) {
  const f = await launchLive({ theme, thread: 'Run code block', env: { KOKO_WINDOW_SIZE: '1280x820' } })
  try {
    const app = f.app, count = (id: string) => app.getByTestId(id).count()
    await until(async () => (await count('code-header')) >= 3, 'code headers', 30000)
    if (process.env.RUN_CODE_BEFORE) {
      // Baseline on main: code headers carry wrap and copy only.
      assert.equal(await count('code-run'), 0, 'no Run action before #254')
      await until(async () => (await count('offer-later')) > 0, 'account offer', 6000).catch(() => {})
      if (await count('offer-later')) { await app.getByTestId('offer-later').click(); await Bun.sleep(400) }
      await Bun.sleep(500)
      await app.screenshot({ path: `${out}/before-${theme}.png` })
      console.log(`PASS ${theme} (before): no Run action`)
      continue
    }
    // A seeded account offer can cover the corner; dismiss it whenever it shows so captures stay clean.
    const dismissOffer = async () => { if (await count('offer-later')) { await app.getByTestId('offer-later').click(); await Bun.sleep(400) } }
    await until(async () => (await count('offer-later')) > 0, 'account offer', 6000).catch(() => {})
    await dismissOffer()
    // Both bash blocks offer Run; the Python block does not.
    assert.equal(await count('code-run'), 2, 'Run on shell blocks only')
    await Bun.sleep(500)
    await app.screenshot({ path: `${out}/resting-${theme}.png` })
    const runs = await app.getByTestId('code-run').all()
    // Single line: runs on the click, into a fresh terminal tab.
    await app.mouse.click(centre(runs[0]!.bounds!))
    await until(async () => (await count('terminal-screen')) > 0, 'terminal opened', 20000)
    await Bun.sleep(2000)
    await dismissOffer()
    await app.screenshot({ path: `${out}/ran-single-${theme}.png` })
    // Back to the chat; the multi-line block asks first.
    await app.getByTestId('tab-chat').click()
    await until(async () => (await count('code-run')) === 2, 'back in chat', 10000)
    const runs2 = await app.getByTestId('code-run').all()
    await app.mouse.click(centre(runs2[1]!.bounds!))
    await until(async () => (await count('code-run-confirm')) > 0, 'confirm dialog', 10000)
    await Bun.sleep(400)
    await app.screenshot({ path: `${out}/confirm-${theme}.png` })
    await app.getByTestId('code-run-confirm-run').click()
    await until(async () => (await count('terminal-screen')) > 0, 'terminal again', 20000)
    await Bun.sleep(1500)
    await dismissOffer()
    await app.screenshot({ path: `${out}/ran-multi-${theme}.png` })
    console.log(`PASS ${theme}: Run on shell blocks only, single line ran, multi-line confirmed then ran`)
  } catch (error) { console.log(f.diagnostics()); throw error } finally { await f.close() }
}
process.exit(0)
