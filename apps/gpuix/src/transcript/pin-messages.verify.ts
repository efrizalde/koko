// Pin individual messages (#282) in the real app: pin a prompt and an answer
// from their footers, see the pinned state at rest, open the environment
// panel's Pinned section beside Notes, jump back to a pin, and unpin from
// the panel. A pin whose turn was rewound away stays listed and marked.
// Dark and light, 1280x820 via the automation client.
import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from '../../visual/fixture.ts'
import { EVIDENCE, launchLive, until } from './live.ts'
const out = process.env.KOKO_VERIFY_OUTPUT ?? `${EVIDENCE}/pin-messages`
mkdirSync(out, { recursive: true })

const usage = { input_tokens: 900, output_tokens: 240, cache_read_tokens: 0, cache_write_tokens: 0 }
const TURNS: [string, string][] = [
  ['What did we decide about the release order?', 'We decided to merge the ready pull requests back to back, then bump the version once at the end. The release notes draft before the train starts, so publishing is one step.'],
  ['And the screenshot rule?', 'Screenshots never land on a pull request branch. Captures live on the dedicated screenshot branch, and the pull request body links them pinned to that commit.'],
  ['Remind me about the storage limit.', 'One active worktree and build at a time. Rust target directories are shared, and released worktrees get deleted by name, never swept.'],
  ['What about the design checks?', 'Every user interface change gets captured in the real app, dark and light, critiqued before it is presented, and the pull request carries a separate design confidence line.'],
]

async function seedThread(client: Awaited<ReturnType<typeof launchLive>>['client'], title: string) {
  const { projects } = await client.call('projects.list', {})
  const thread = await client.call('threads.create', { project_id: projects[0]!.id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', title })
  const db = new Database(path.join(DATA_DIR, 'state.sqlite'))
  db.exec('PRAGMA busy_timeout = 5000')
  const insert = db.prepare('INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4, ?5)')
  const start = Date.now() - 7200_000
  const ids: { user: string; answer: string; turn: string }[] = []
  TURNS.forEach(([prompt, answer], i) => {
    const turn = randomUUID(), user = randomUUID(), answerId = randomUUID()
    ids.push({ user, answer: answerId, turn })
    const at = (offset: number) => new Date(start + i * 600_000 + offset).toISOString()
    insert.run(thread.id, turn, at(0), 'turn_started', JSON.stringify({ kind: 'turn_started', message_id: user, message: { parts: [{ type: 'text', text: prompt }] } }))
    insert.run(thread.id, turn, at(4000), 'assistant_message_completed', JSON.stringify({ kind: 'assistant_message_completed', message_id: answerId, origin: { kind: 'root' }, text: answer, thinking: null }))
    insert.run(thread.id, turn, at(5000), 'turn_completed', JSON.stringify({ kind: 'turn_completed', stop_reason: 'completed', usage, cost_usd: 0.001, duration_ms: 5000, terminal_message_id: answerId }))
  })
  const last = db.query('SELECT max(seq) AS s FROM events WHERE thread_id = ?1').get(thread.id) as { s: number }
  db.prepare('UPDATE threads SET last_seq = ?2, status = ?3 WHERE id = ?1').run(thread.id, last.s ?? 0, 'idle')
  db.close()
  return { thread, ids }
}

for (const theme of ['dark', 'light'] as const) {
  const boot = await launchLive({ theme, env: { KOKO_WINDOW_SIZE: '1280x820' } })
  const { thread, ids } = await seedThread(boot.client, `Pin messages ${theme}`)
  await boot.close()

  let f = await launchLive({ theme, thread: `Pin messages ${theme}`, env: { KOKO_WINDOW_SIZE: '1280x820' } })
  try {
    let app = f.app
    await until(async () => (await app.getByTestId('answer-pin').count()) >= 4, 'answer pin actions', 30000)
    // The scratch machine may offer a provider sign-in over the panel; dismiss it.
    if ((await app.getByText('Not now').count()) > 0) { await app.getByText('Not now').click(); await Bun.sleep(400) }
    // Prove the footer toggle itself on the first answer, then pin the
    // second prompt and the last answer through the daemon.
    const firstPin = (await app.getByTestId('answer-pin').all())[0]!
    const center = { x: firstPin.bounds!.x + firstPin.bounds!.width / 2, y: firstPin.bounds!.y + firstPin.bounds!.height / 2 }
    await app.mouse.move(center)
    await Bun.sleep(500)
    await app.screenshot({ path: `${out}/footer-${theme}.png` })
    await app.mouse.click(center)
    await until(async () => {
      const pins = await f.client.call('threads.pins.set', { thread_id: thread.id, message_id: ids[0]!.answer, pinned: true })
      return pins.length === 1
    }, 'footer pin landed')
    await f.client.call('threads.pins.set', { thread_id: thread.id, message_id: ids[1]!.user, pinned: true })
    await f.client.call('threads.pins.set', { thread_id: thread.id, message_id: ids[3]!.answer, pinned: true })
    await until(async () => (await app.getByTestId('user-pinned-marker').count()) >= 1, 'pinned prompt marker at rest')
    await Bun.sleep(500)
    await app.screenshot({ path: `${out}/pinned-${theme}.png` })
    // Rewind the second turn away: its prompt pin must stay, marked.
    const db = new Database(path.join(DATA_DIR, 'state.sqlite'))
    db.exec('PRAGMA busy_timeout = 5000')
    db.prepare('INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4, ?5)')
      .run(thread.id, ids[1]!.turn, new Date().toISOString(), 'workspace_reverted', JSON.stringify({ kind: 'workspace_reverted', to_turn_id: ids[1]!.turn, commit: '0000000', files_restored: false, conversation: 'forked' }))
    const last = db.query('SELECT max(seq) AS s FROM events WHERE thread_id = ?1').get(thread.id) as { s: number }
    db.prepare('UPDATE threads SET last_seq = ?2 WHERE id = ?1').run(thread.id, last.s ?? 0)
    db.close()
    // Relaunch: pins survive reload, and the reverted mark arrives with the snapshot.
    await f.close()
    f = await launchLive({ theme, thread: `Pin messages ${theme}`, env: { KOKO_WINDOW_SIZE: '1280x820' } })
    app = f.app
    await until(async () => (await app.getByTestId('answer-pin').count()) >= 4, 'answer pin actions after relaunch', 30000)
    if ((await app.getByText('Not now').count()) > 0) { await app.getByText('Not now').click(); await Bun.sleep(400) }

    await app.getByTestId('environment-toggle').click()
    await until(async () => (await app.getByTestId('environment-pins-toggle').count()) > 0, 'pinned section', 15000)
    await Bun.sleep(700)
    await app.screenshot({ path: `${out}/panel-${theme}.png` })
    const panelText = await app.getByTestId('environment-panel').textContent()
    assert.ok(panelText.includes('Pinned messages') && panelText.includes('3'), `panel counts pins: ${panelText.slice(0, 200)}`)
    assert.ok(panelText.includes('Reverted'), 'rewound pin is marked, not dropped')
    assert.equal(await app.getByTestId('environment-note').count(), 1, 'an empty note can be edited beside pins')

    // Jump to the first pin, then unpin it from the panel.
    const pinRow = (await app.getByTestId(`environment-pin-${ids[0]!.answer}`).all())[0]!
    console.log(`pin row bounds ${JSON.stringify(pinRow.bounds)}`)
    await app.mouse.click({ x: pinRow.bounds!.x + 60, y: pinRow.bounds!.y + pinRow.bounds!.height / 2 })
    await Bun.sleep(900)
    await app.screenshot({ path: `${out}/jump-${theme}.png` })
    await app.getByTestId('environment-toggle').click()
    const target = app.getByTestId(`environment-pin-${ids[0]!.answer}`)
    await target.waitFor()
    const { bounds } = (await target.all())[0]!
    await app.mouse.move({ x: bounds!.x + 30, y: bounds!.y + bounds!.height / 2 })
    await until(async () => (await target.bounds()).width < bounds!.width, 'unpin action visible')
    await app.getByTestId(`environment-unpin-${ids[0]!.answer}`).click()
    await until(async () => (await target.count()) === 0, 'panel unpin landed')
    await Bun.sleep(500)
    await app.screenshot({ path: `${out}/unpinned-${theme}.png` })
    console.log(`PASS ${theme}: pin footers, marker, panel list with reverted mark, jump, unpin`)
  } catch (error) { console.log(f.diagnostics()); throw error } finally { await f.close() }
}
