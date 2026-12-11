// Failed-thread attention expiry (issue #339) against a real scratch daemon, in the real app. Three threads carry
// failed turns seeded as the daemon itself records them (turn_started, turn_failed, thread_updated events plus the
// thread row), aged in the scratch store: one fresh, one seconds short of the four-hour bound, one eight days old.
// A live provider turn is not used: the fixture provider retries a refused sign-in for many minutes, which would
// make the ages unmeasurable. The attention filter lists the fresh and the expiring one, never the stale one; the
// expiring one drops out live as the bound passes; the stale one sits in Older with its failed state intact.
//
// KOKOD=<kokod binary> R3_SCRATCH=<scratch dir> KOKO_VERIFY_OUTPUT=<screenshot dir> bun src/nav/attention-expiry.verify.ts
// MODE=before runs the same fixture against the pre-change build: every failure keeps claiming attention.
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { launchFixture } from '../requests/harness.ts'

const MODE = process.env.MODE ?? 'after'
const R3 = process.env.R3_SCRATCH ?? '/tmp/koko-expiry-scratch'
const OUT = process.env.KOKO_VERIFY_OUTPUT ?? '/tmp/koko-expiry-shots'
const KOKOD = process.env.KOKOD ?? path.resolve(import.meta.dir, '../../../../target/debug/kokod')
const ENTRY = path.resolve(import.meta.dir, '../main.tsx')
const PORT = 4333
const HOUR = 3_600_000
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

let lastApp: Awaited<ReturnType<typeof launchFixture>> | undefined
const painted = async (app: Awaited<ReturnType<typeof launchFixture>>['app']) => { await app.clock.fastForward(16); await app.screenshot({ path: `${R3}/.flush.png` }); return String((await app.call('getPaintedText', {})).text) }

async function run(theme: 'dark' | 'light') {
  rmSync(R3, { recursive: true, force: true }); mkdirSync(R3, { recursive: true })
  const repo = path.join(R3, 'repo')
  execFileSync('git', ['init', '-q', repo])
  writeFileSync(path.join(repo, 'README.md'), '# Expiry fixture\n')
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
  try {
    client = await connect()
    const project = await client.call('projects.add', { path: repo, name: 'Expiry fixture' })

    const createThread = async (title: string) => {
      const created = await client!.call('threads.create', { project_id: project.id, title, provider: { kind: 'codex', instance: 'default' }, permission_mode: 'full-access' })
      return (created as { id?: string }).id ?? (created as unknown as { thread: { id: string } }).thread.id
    }
    const freshId = await createThread('Fresh failure')
    const expiringId = await createThread('Expiring failure')
    const staleId = await createThread('Stale failure')

    // Seed each failed turn as the daemon records one: turn_started, turn_failed, then thread_updated carrying
    // the failed thread row, all stamped at the failure's age. The expiring one crosses the bound ~45s after the
    // app opens; the stale one is five hours old and daemon-inactive, so Older folding is judged too.
    const now = Date.now()
    const stamp = (ms: number) => new Date(ms).toISOString()
    const db = path.join(R3, 'data', 'state.sqlite')
    const sql = (statement: string) => execFileSync('sqlite3', [db, statement])
    const list = await client.call('threads.list', {})
    const seedFailure = (id: string, failedAt: number) => {
      const base = list.threads.find((t: { id: string }) => t.id === id) as unknown as Record<string, unknown> | undefined
      assert.ok(base, `thread ${id} listed`)
      const turnId = crypto.randomUUID(), messageId = crypto.randomUUID()
      const esc = (value: unknown) => JSON.stringify(value).replaceAll("'", "''")
      // The thread was created an hour before it failed: age its creation stamps too, or the Older planner's
      // inactivity clock (the latest of creation and last turn) reads it as brand new.
      const createdAt = failedAt - HOUR
      sql(`UPDATE events SET at = '${stamp(createdAt)}' WHERE thread_id = '${id}';`)
      sql(`INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES ('${id}', '${turnId}', '${stamp(failedAt - 5000)}', 'turn_started', '${esc({ kind: 'turn_started', message_id: messageId, message: { parts: [{ type: 'text', text: 'Say hello.' }] } })}');`)
      sql(`INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES ('${id}', '${turnId}', '${stamp(failedAt)}', 'turn_failed', '${esc({ kind: 'turn_failed', error: 'The provider refused the request (401).', problem: null })}');`)
      const seq = Number(execFileSync('sqlite3', [db, 'SELECT MAX(seq) FROM events;'], { encoding: 'utf8' }).trim()) + 1
      const thread = { ...base, status: 'failed', created_at: stamp(createdAt), updated_at: stamp(failedAt), last_seq: seq }
      sql(`INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES ('${id}', NULL, '${stamp(failedAt)}', 'thread_updated', '${esc({ kind: 'thread_updated', thread })}');`)
      sql(`UPDATE threads SET status = 'failed', created_at = '${stamp(createdAt)}', updated_at = '${stamp(failedAt)}', last_seq = ${seq} WHERE id = '${id}';`)
    }
    seedFailure(freshId, now - 10 * 60000)
    // Three minutes of headroom: the Older sweep wait and the app launch happen before the bound is judged.
    seedFailure(expiringId, now - 4 * HOUR + 180000)
    // Eight days old: past the attention bound and past the daemon's seven-day Older threshold, so the daemon's
    // own Older sweep stamps it (a hand-written older_at would be cleared by that sweep, rightly).
    seedFailure(staleId, now - 8 * 24 * HOUR)
    const expiresAt = now + 180000

    // Restart so the daemon serves exactly the seeded store, then prove the seeding through the API.
    client.close()
    await stop(daemon)
    daemon = startDaemon()
    client = await connect()
    const seeded = await client.call('threads.list', {})
    for (const id of [freshId, expiringId, staleId]) {
      const t = seeded.threads.find((x: { id: string }) => x.id === id) as { status?: string } | undefined
      assert.equal(t?.status, 'failed', `seeded thread ${id} reads failed`)
    }
    await until(async () => {
      const list = await client!.call('threads.list', {})
      return !!(list.threads.find((x: { id: string }) => x.id === staleId) as { older_at?: string } | undefined)?.older_at
    }, 'the Older sweep stamps the stale failure', 180000)

    const clientDir = path.join(R3, 'client'), creds = path.join(R3, 'credentials')
    mkdirSync(clientDir, { recursive: true }); mkdirSync(creds, { recursive: true })
    const f = await launchFixture(ENTRY, {
      GPUIX_BACKGROUND: '1', KOKO_OPAQUE: '1', KOKO_APPEARANCE: theme, KOKO_REDUCED_MOTION: '1', KOKO_NO_ACTIVATE: '1',
      KOKO_DATA_DIR: path.join(R3, 'data'), KOKO_CLIENT_CONFIG_DIR: clientDir, KOKO_GPUIX_CREDENTIALS_DIR: creds,
      KOKO_URL: '', KOKO_TOKEN: '',
    })
    closers.push(() => f.close())
    lastApp = f
    const app = f.app
    const shot = async (name: string) => { await Bun.sleep(400); await app.screenshot({ path: `${OUT}/${MODE}-${name}-${theme}.png` }) }
    await app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
    await until(async () => (await app.getByTestId(`thread-${freshId}`).count()) > 0, 'sidebar lists the failures', 60000)
    // The account offer card is not part of this fixture; wave it off so captures judge the sidebar only.
    if ((await app.getByTestId('offer-later').count()) > 0) await app.getByTestId('offer-later').click()
    const row = async (id: string) => (await app.getByTestId(`thread-${id}`).count()) > 0

    // The attention filter: the triage queue itself. Row presence is the assertion; the home pane's Continue
    // list names every thread regardless and must not count.
    await app.getByTestId('sidebar-bell').click()
    await Bun.sleep(600)
    assert.ok(await row(freshId), 'the fresh failure claims attention')
    assert.ok(await row(expiringId), 'the expiring failure still claims attention before the bound')
    if (MODE === 'after') assert.ok(!(await row(staleId)), 'the stale failure no longer claims attention')
    else assert.ok(await row(staleId), 'before: the stale failure still claims attention')
    await shot('attention-before-expiry')

    // The bound passes with the list open: the expiring claim clears live, no restart.
    const waitMs = Math.max(0, expiresAt - Date.now()) + 15000
    await until(async () => {
      await app.clock.fastForward(1000)
      return MODE === 'after' ? !(await row(expiringId)) : Date.now() > expiresAt + 5000
    }, 'the expiring claim clears live', waitMs + 60000)
    assert.ok(await row(freshId), 'the fresh failure still claims attention after the bound')
    if (MODE === 'after') assert.ok(!(await row(expiringId)), 'the expiring failure stopped claiming attention at the bound')
    else assert.ok(await row(expiringId), 'before: the expiring failure keeps claiming attention past the bound')
    await shot('attention-after-expiry')

    // Back to all threads: the stale failure folded into Older (after), its row glyph and thread state intact.
    await app.getByTestId('sidebar-bell').click()
    await Bun.sleep(600)
    if (MODE === 'after') {
      assert.ok((await app.getByTestId(`older-${project.id}`).count()) > 0, 'the Older group is present')
      assert.ok(!(await row(staleId)), 'the stale failure folded into Older')
      assert.ok(await row(freshId), 'the fresh failure stays in the main list')
      await app.getByTestId(`older-${project.id}`).click()
      await until(async () => row(staleId), 'Older opens to the stale failure', 20000)
    }
    await shot('sidebar-after')
    await app.getByTestId(`thread-${staleId}`).click()
    await until(async () => /fail/i.test(await painted(app)), 'the stale thread still shows its failure', 30000)
    await shot('stale-thread')
    console.log(`PASS ${theme} ${MODE}: attention expiry live, Older folding, failure state intact`)
  } catch (error) {
    console.log(`FAIL ${theme}:`, error)
    if (lastApp) { await lastApp.app.screenshot({ path: `${OUT}/failed-${theme}.png` }).catch(() => {}); console.log((await painted(lastApp.app).catch(() => '')).slice(-1200)); console.log(lastApp.diagnostics().slice(-1500)) }
    throw error
  } finally {
    for (const close of closers.reverse()) await Promise.resolve(close()).catch(() => {})
    client?.close()
    await stop(daemon).catch(() => {})
  }
}

for (const theme of (process.env.THEMES ?? 'dark,light').split(',') as ('dark' | 'light')[]) await run(theme)
process.exit(0)
