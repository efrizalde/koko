// Expired-question answer restore (issue #278) against a real scratch daemon, in the real app. A pending
// question is seeded as the daemon records one (turn_started + approval_requested events, the approvals row,
// the thread awaiting approval). The reader types an answer; the draft must reach the UI state file. The
// daemon then restarts, which denies the pending question as "daemon restarted"; the reopened thread shows
// one restore notice, Restore puts the typed answers into the composer after the existing draft text, and
// nothing is sent. A second expired question proves Dismiss forgets its draft.
//
// KOKOD=<kokod binary> R3_SCRATCH=<scratch dir> KOKO_VERIFY_OUTPUT=<screenshot dir> bun src/requests/expired-restore.verify.ts
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { launchFixture } from './harness.ts'

const R3 = process.env.R3_SCRATCH ?? '/tmp/koko-expired-restore-scratch'
const OUT = process.env.KOKO_VERIFY_OUTPUT ?? '/tmp/koko-expired-restore-shots'
const KOKOD = process.env.KOKOD ?? path.resolve(import.meta.dir, '../../../../target/debug/kokod')
const ENTRY = path.resolve(import.meta.dir, '../main.tsx')
const PORT = 4341
mkdirSync(OUT, { recursive: true })

const until = async (check: () => Promise<boolean> | boolean, label: string, ms = 30000) => {
  const end = Date.now() + ms
  for (;;) { try { if (await check()) return } catch { /* not yet */ } if (Date.now() > end) throw Error(`Timed out: ${label}`); await Bun.sleep(80) }
}

function startDaemon(): ChildProcess {
  const dir = path.join(R3, 'data')
  mkdirSync(dir, { recursive: true }); mkdirSync(path.join(R3, 'home'), { recursive: true })
  return spawn(KOKOD, ['--data-dir', dir, '--port', String(PORT)], { env: { HOME: path.join(R3, 'home'), PATH: process.env.PATH ?? '', KOKO_HEADLESS: '1' }, stdio: ['ignore', 'ignore', openSync(path.join(R3, 'daemon.log'), 'a')] })
}
const stop = async (child: ChildProcess) => { child.kill(); await new Promise<void>((resolve) => { if (child.exitCode !== null) resolve(); else child.once('exit', () => resolve()) }) }

const ANSWER = 'Grid, but collapse the sidebar under 900 pt'

async function run(theme: 'dark' | 'light') {
  rmSync(R3, { recursive: true, force: true }); mkdirSync(R3, { recursive: true })
  const repo = path.join(R3, 'repo')
  execFileSync('git', ['init', '-q', repo])
  writeFileSync(path.join(repo, 'README.md'), '# Restore fixture\n')
  execFileSync('git', ['-C', repo, 'add', 'README.md'])
  execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'Fixture'])

  let daemon = startDaemon()
  const closers: (() => Promise<void> | void)[] = []
  let client: KokoClient | undefined
  const connect = async () => {
    await until(() => existsSync(path.join(R3, 'data', 'daemon.token')), 'daemon token', 30000)
    const c = new KokoClient({ url: `ws://127.0.0.1:${PORT}/ws`, token: readFileSync(path.join(R3, 'data', 'daemon.token'), 'utf8').trim() })
    c.connect()
    await until(() => c.status === 'open', 'daemon connection', 30000)
    return c
  }
  const db = path.join(R3, 'data', 'state.sqlite')
  const sql = (statement: string) => execFileSync('sqlite3', [db, statement])
  const esc = (value: unknown) => JSON.stringify(value).replaceAll("'", "''")
  const stamp = (ms: number) => new Date(ms).toISOString()

  try {
    client = await connect()
    const project = await client.call('projects.add', { path: repo, name: 'Restore fixture' })
    const created = await client.call('threads.create', { project_id: project.id, title: 'Layout question', provider: { kind: 'codex', instance: 'default' }, permission_mode: 'full-access' })
    const threadId = (created as { id?: string }).id ?? (created as unknown as { thread: { id: string } }).thread.id
    const list = await client.call('threads.list', {})
    const base = list.threads.find((t: { id: string }) => t.id === threadId) as unknown as Record<string, unknown>
    assert.ok(base, 'thread listed')

    // Seed the pending question exactly as the daemon records one, while it runs.
    const now = Date.now()
    const turnId = crypto.randomUUID(), approvalId = crypto.randomUUID()
    const questions = [{
      id: 'Which layout should the settings page use?', question: 'Which layout should the settings page use?', header: 'Layout',
      options: [{ label: 'Grid', description: 'Sidebar and content side by side' }, { label: 'Stack', description: 'One column' }],
      multi_select: false, allow_custom: true, secret: false, attachments: false,
    }]
    const approval = {
      id: approvalId, thread_id: threadId, turn_id: turnId, tool_call_id: 'call-1', created_at: stamp(now - 60000),
      suggestions: [], summary: 'Which layout should the settings page use?', tool_name: 'AskUserQuestion',
      input: { questions: questions.map((q) => ({ question: q.question, header: q.header, multiSelect: false, options: q.options })) },
      questions,
    }
    sql(`INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES ('${threadId}', '${turnId}', '${stamp(now - 61000)}', 'turn_started', '${esc({ kind: 'turn_started', message_id: crypto.randomUUID(), message: { parts: [{ type: 'text', text: 'Design the settings page.' }] } })}');`)
    sql(`INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES ('${threadId}', '${turnId}', '${stamp(now - 60000)}', 'approval_requested', '${esc({ kind: 'approval_requested', approval })}');`)
    sql(`INSERT INTO approvals(id, thread_id, turn_id, payload, resolved, decision, created_at) VALUES ('${approvalId}', '${threadId}', '${turnId}', '${esc(approval)}', 0, NULL, '${stamp(now - 60000)}');`)
    const seq = Number(execFileSync('sqlite3', [db, 'SELECT MAX(seq) FROM events;'], { encoding: 'utf8' }).trim()) + 1
    const thread = { ...base, status: 'awaiting-approval', updated_at: stamp(now - 60000), last_seq: seq }
    sql(`INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES ('${threadId}', NULL, '${stamp(now - 60000)}', 'thread_updated', '${esc({ kind: 'thread_updated', thread })}');`)
    sql(`UPDATE threads SET status = 'awaiting-approval', updated_at = '${stamp(now - 60000)}', last_seq = ${seq} WHERE id = '${threadId}';`)

    const clientDir = path.join(R3, 'client'), creds = path.join(R3, 'credentials')
    mkdirSync(clientDir, { recursive: true }); mkdirSync(creds, { recursive: true })
    const launch = async () => {
      const f = await launchFixture(ENTRY, {
        GPUIX_BACKGROUND: '1', KOKO_OPAQUE: '1', KOKO_APPEARANCE: theme, KOKO_REDUCED_MOTION: '1', KOKO_NO_ACTIVATE: '1',
        KOKO_DATA_DIR: path.join(R3, 'data'), KOKO_CLIENT_CONFIG_DIR: clientDir, KOKO_GPUIX_CREDENTIALS_DIR: creds,
        KOKO_URL: '', KOKO_TOKEN: '',
      })
      closers.push(() => f.close())
      return f.app
    }
    const painted = async (app: Awaited<ReturnType<typeof launch>>) => { await app.clock.fastForward(16); await app.screenshot({ path: `${R3}/.flush.png` }); return String((await app.call('getPaintedText', {})).text) }
    const shot = async (app: Awaited<ReturnType<typeof launch>>, name: string) => { await Bun.sleep(400); await app.screenshot({ path: `${OUT}/${name}-${theme}.png` }) }
    const uiFile = path.join(R3, 'data', 'gpuix-ui.json')
    const savedDrafts = () => {
      try { return JSON.parse(readFileSync(uiFile, 'utf8'))['koko.question.drafts'] ?? {} } catch { return {} }
    }

    // Phase 1: the card is live; the reader types a free answer instead of picking.
    let app = await launch()
    await app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
    await until(async () => (await app.getByTestId(`thread-${threadId}`).count()) > 0, 'sidebar lists the thread', 60000).catch(async (e) => {
      await shot(app, 'debug-sidebar')
      throw Error(`${e.message}; painted: ${(await painted(app)).slice(0, 1200)}`)
    })
    if ((await app.getByTestId('offer-later').count()) > 0) await app.getByTestId('offer-later').click()
    await app.getByTestId(`thread-${threadId}`).click()
    await app.getByTestId('question-panel').waitFor({ timeoutMs: 30000 })
    await app.getByTestId('question-panel').press('3')
    await app.getByTestId('question-answer').fill(ANSWER)
    await until(() => savedDrafts()[approvalId]?.answers?.[0]?.custom === ANSWER, 'the typed answer reaches the UI state file', 20000)
    await shot(app, 'card-typed')
    assert.ok((await painted(app)).includes('Grid'), 'the question card shows its options')
    await closers.pop()?.()

    // Phase 2: the daemon restarts and the question expires; the notice offers the typed answer back.
    client.close()
    await stop(daemon)
    daemon = startDaemon()
    client = await connect()
    await until(async () => {
      const t = await client!.call('threads.get', { thread_id: threadId }).catch(() => null) as { pending_approvals?: unknown[] } | null
      return !!t && (t.pending_approvals?.length ?? 0) === 0
    }, 'the restart expires the pending question', 30000)

    app = await launch()
    await app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
    await until(async () => (await app.getByTestId(`thread-${threadId}`).count()) > 0, 'sidebar lists the thread again', 60000)
    await app.getByTestId(`thread-${threadId}`).click()
    await app.getByTestId('expired-answers-notice').waitFor({ timeoutMs: 30000 })
    assert.ok((await painted(app)).includes('expired'), 'the expiry is on record in the transcript')
    await shot(app, 'notice')

    // An existing composer draft is kept; the restored answers land after it, unsent.
    await app.getByTestId('composer').fill('Also, one more thing:')
    await app.getByTestId('expired-answers-restore').click()
    await until(async () => (await app.getByTestId('expired-answers-notice').count()) === 0, 'the notice clears after restore', 20000)
    const text = await painted(app)
    assert.ok(text.includes('Also, one more thing:') && text.includes(ANSWER), 'the composer holds the old draft and the restored answer')
    await until(() => !savedDrafts()[approvalId], 'the saved draft is forgotten after restore', 20000)
    await shot(app, 'restored')
    await closers.pop()?.()

    // Phase 3: a second expired question with a saved draft; Dismiss forgets it without touching the composer.
    const approval2 = crypto.randomUUID()
    const ui = JSON.parse(readFileSync(uiFile, 'utf8'))
    ui['koko.question.drafts'] = {
      [approval2]: {
        key: approval2, threadId, updatedAt: Date.now(),
        answers: [{ id: 'Which layout should the settings page use?', title: 'Which layout should the settings page use?', selected: ['Stack'], custom: '', touched: true }],
      },
    }
    writeFileSync(uiFile, JSON.stringify(ui))
    sql(`INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES ('${threadId}', '${turnId}', '${stamp(Date.now())}', 'approval_requested', '${esc({ kind: 'approval_requested', approval: { ...approval, id: approval2 } })}');`)
    sql(`INSERT INTO approvals(id, thread_id, turn_id, payload, resolved, decision, created_at) VALUES ('${approval2}', '${threadId}', '${turnId}', '${esc({ ...approval, id: approval2 })}', 1, '${esc({ decision: 'deny', reason: 'daemon restarted' })}', '${stamp(Date.now())}');`)
    sql(`INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES ('${threadId}', '${turnId}', '${stamp(Date.now())}', 'approval_resolved', '${esc({ kind: 'approval_resolved', approval_id: approval2, decision: { decision: 'deny', reason: 'daemon restarted' } })}');`)
    const seq2 = Number(execFileSync('sqlite3', [db, 'SELECT MAX(seq) FROM events;'], { encoding: 'utf8' }).trim())
    sql(`UPDATE threads SET last_seq = ${seq2} WHERE id = '${threadId}';`)

    app = await launch()
    await app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
    await until(async () => (await app.getByTestId(`thread-${threadId}`).count()) > 0, 'sidebar lists the thread a third time', 60000)
    await app.getByTestId(`thread-${threadId}`).click()
    await app.getByTestId('expired-answers-notice').waitFor({ timeoutMs: 30000 })
    await shot(app, 'notice-dismiss')
    await app.getByTestId('expired-answers-dismiss').click()
    await until(async () => (await app.getByTestId('expired-answers-notice').count()) === 0, 'the notice clears after dismiss', 20000)
    await until(() => !savedDrafts()[approval2], 'dismiss forgets the saved draft', 20000)
    await shot(app, 'dismissed')
    await closers.pop()?.()

    console.log(`PASS ${theme}: typed answer kept, expiry notice, restore merges unsent, dismiss forgets`)
  } finally {
    for (const close of closers.reverse()) await close()
    client?.close()
    await stop(daemon)
  }
}

for (const theme of ['dark', 'light'] as const) await run(theme)
