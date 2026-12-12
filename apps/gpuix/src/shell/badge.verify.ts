// OS badge count (#334), in the real app against a scratch daemon.
//
// Two seeded failed threads need attention, so the badge log (the
// `KOKO_BADGE_LOG` seam: what the app asked the system to put on its icon)
// reads 2 at startup. Settings › Notifications shows the badge switch;
// turning it off clears the badge, on restores it. A live turn sent while
// the reader sits in Settings adds its thread to the count; opening that
// thread clears it again when the turn finished unseen. `BADGE_BEFORE=1`
// launches a build without the feature: no badge row, no badge updates.
//
//   KOKOD=<kokod binary> BADGE_SCRATCH=<dir> KOKO_VERIFY_OUTPUT=<screenshot dir> bun src/shell/badge.verify.ts
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Database } from 'bun:sqlite'
import { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { launchFixture } from '../requests/harness.ts'

const SCRATCH = process.env.BADGE_SCRATCH ?? '/tmp/gpuix-scratch/badge'
const OUT = process.env.KOKO_VERIFY_OUTPUT ?? '/tmp/gpuix-scratch/badge-shots'
const KOKOD = process.env.KOKOD ?? path.resolve(import.meta.dir, '../../../../target/debug/kokod')
const BEFORE = process.env.BADGE_BEFORE === '1'
const ENTRY = BEFORE ? process.env.BADGE_BEFORE_ENTRY! : path.resolve(import.meta.dir, '../main.tsx')
const PORT = 4319
mkdirSync(OUT, { recursive: true })

const until = async (check: () => Promise<boolean> | boolean, label: string, ms = 30000) => {
  const end = Date.now() + ms
  for (;;) { try { if (await check()) return } catch { /* not yet */ } if (Date.now() > end) throw Error(`Timed out: ${label}`); await Bun.sleep(60) }
}

function startDaemon(): ChildProcess {
  const dir = path.join(SCRATCH, 'data')
  mkdirSync(dir, { recursive: true }); mkdirSync(path.join(SCRATCH, 'home'), { recursive: true })
  return spawn(KOKOD, ['--data-dir', dir, '--port', String(PORT)], {
    env: { HOME: path.join(SCRATCH, 'home'), PATH: process.env.PATH ?? '', KOKO_HEADLESS: '1' },
    stdio: ['ignore', 'ignore', openSync(path.join(SCRATCH, 'daemon.log'), 'a')],
  })
}

async function run(theme: 'dark' | 'light') {
  rmSync(SCRATCH, { recursive: true, force: true }); mkdirSync(SCRATCH, { recursive: true })
  const repo = path.join(SCRATCH, 'repo')
  mkdirSync(repo, { recursive: true })
  writeFileSync(path.join(repo, 'README.md'), '# Badge fixture\n')
  execFileSync('git', ['init', '-q', repo])
  execFileSync('git', ['-C', repo, 'add', '.'])
  execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'Fixture'])

  const daemon = startDaemon()
  const closers: (() => Promise<void> | void)[] = [() => { daemon.kill() }]
  try {
    await until(() => existsSync(path.join(SCRATCH, 'data', 'daemon.token')), 'daemon token', 30000)
    const token = readFileSync(path.join(SCRATCH, 'data', 'daemon.token'), 'utf8').trim()
    const client = new KokoClient({ url: `ws://127.0.0.1:${PORT}/ws`, token })
    client.connect()
    await until(() => client.status === 'open', 'daemon connection', 30000)
    closers.push(() => client.close?.())

    const project = await client.call('projects.add', { path: repo, name: 'Badge fixture' })
    const failedThread = async (title: string) => {
      const thread = await client.call('threads.create', { project_id: project.id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', title })
      const db = new Database(path.join(SCRATCH, 'data', 'state.sqlite'))
      db.exec('PRAGMA busy_timeout = 5000')
      const insert = db.prepare('INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4, ?5)')
      const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString()
      const turn = crypto.randomUUID()
      insert.run(thread.id, turn, ago(120), 'turn_started', JSON.stringify({ kind: 'turn_started', message_id: crypto.randomUUID(), message: { parts: [{ type: 'text', text: 'Run the checks' }] } }))
      insert.run(thread.id, turn, ago(110), 'turn_failed', JSON.stringify({ kind: 'turn_failed', error: 'The checks could not run' }))
      const last = db.query('SELECT max(seq) AS s FROM events WHERE thread_id = ?1').get(thread.id) as { s: number }
      db.prepare('UPDATE threads SET last_seq = ?2, status = ?3 WHERE id = ?1').run(thread.id, last.s, 'failed')
      db.close()
      return thread
    }
    await failedThread('Harbour checks')
    await failedThread('Tide table')

    const badgeLog = path.join(SCRATCH, 'badge.log')
    const badgeCounts = () => existsSync(badgeLog) ? readFileSync(badgeLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => Number(line.replace('badge ', ''))) : []
    const lastBadge = () => badgeCounts().at(-1)

    const clientDir = path.join(SCRATCH, 'client'), creds = path.join(SCRATCH, 'credentials')
    mkdirSync(clientDir, { recursive: true }); mkdirSync(creds, { recursive: true })
    const f = await launchFixture(ENTRY, {
      GPUIX_BACKGROUND: '1', KOKO_OPAQUE: '1', KOKO_APPEARANCE: theme, KOKO_REDUCED_MOTION: '1', KOKO_NO_ACTIVATE: '1', KOKO_HEADLESS: '1',
      KOKO_DATA_DIR: path.join(SCRATCH, 'data'), KOKO_CLIENT_CONFIG_DIR: clientDir, KOKO_GPUIX_CREDENTIALS_DIR: creds,
      KOKO_URL: '', KOKO_TOKEN: '', KOKO_BADGE_LOG: badgeLog,
    })
    closers.push(() => f.close())
    const app = f.app
    await app.getByTestId('app-ready').waitFor({ timeoutMs: 60000 })
    const shot = async (name: string) => {
      for (let attempt = 0; ; attempt++) {
        try { await app.screenshot({ path: `${OUT}/${name}.png` }); return } catch (error) {
          if (attempt >= 6) throw error
          await Bun.sleep(1200)
        }
      }
    }
    const painted = async () => {
      await app.clock.fastForward(16)
      try { await app.screenshot({ path: `${SCRATCH}/.flush.png` }) } catch { await Bun.sleep(500); await app.screenshot({ path: `${SCRATCH}/.flush.png` }).catch(() => {}) }
      return String((await app.call('getPaintedText', {})).text)
    }

    await app.getByTestId('rail-settings').click()
    await app.getByTestId('settings-tab-notifications').click()
    await until(async () => (await painted()).includes('Show agent notifications'), 'notifications settings paint', 30000)
    await until(async () => (await painted()).includes('Notification access'), 'settings sections paint', 30000)
    await Bun.sleep(1200)
    await shot(`${BEFORE ? 'before' : 'after'}-settings-${theme}`)

    if (BEFORE) {
      assert.equal(await app.getByTestId('settings-badge').count(), 0, 'no badge switch before the feature')
      assert.deepEqual(badgeCounts(), [], 'no badge updates before the feature')
      console.log(`PASS ${theme} (before): no badge switch and no badge updates`)
      return
    }

    // Two failed threads need attention: the icon says 2 without the reader doing anything.
    await until(() => lastBadge() === 2, 'badge counts the two failed threads', 30000)
    assert.ok((await painted()).includes('Show badge count'), 'the badge switch paints')
    console.log(`PASS ${theme}: badge counts 2 at startup and the switch is on`)

    // The setting turns the badge off and back on, live.
    await app.getByTestId('settings-badge').click()
    await until(() => lastBadge() === 0, 'badge clears when turned off', 15000)
    await app.getByTestId('settings-badge').click()
    await until(() => lastBadge() === 2, 'badge returns when turned on', 15000)
    console.log(`PASS ${theme}: the switch clears and restores the badge`)

    // A live turn finishing (or failing) while the reader sits in Settings joins the count.
    const live = await client.call('threads.create', { project_id: project.id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', title: 'Morning tide' })
    await client.call('threads.send', { thread_id: live.id, message: { parts: [{ type: 'text', text: 'Reply with only the word OK. Do not use any tools.' }] } })
    await until(() => lastBadge() === 3, 'badge counts the live turn', 90000)
    const listed = await client.call('threads.list', {})
    const liveStatus = listed.threads.find((t: { id: string }) => t.id === live.id)?.status
    console.log(`PASS ${theme}: badge counts 3 after the live turn (status ${liveStatus})`)

    // Opening the thread clears its finished-unseen mark; a failed one keeps asking until dismissed.
    await app.getByTestId('settings-back').click()
    await until(async () => (await app.getByTestId(`thread-${live.id}`).count()) > 0, 'live thread row paints', 30000)
    await app.getByTestId(`thread-${live.id}`).click()
    await until(async () => (await painted()).includes('Reply with only the word OK'), 'live thread transcript paints', 30000)
    await Bun.sleep(1200)
    await shot(`after-opened-${theme}`)
    if (liveStatus === 'idle') {
      await until(() => lastBadge() === 2, 'badge drops after viewing the finished thread', 15000)
      console.log(`PASS ${theme}: viewing the finished thread drops the badge to 2`)
    } else {
      assert.equal(lastBadge(), 3, 'a failed thread keeps its badge until dismissed')
      console.log(`PASS ${theme}: the failed thread keeps the badge at 3`)
    }
    console.log(`badge log (${theme}): ${badgeCounts().join(' -> ')}`)
  } finally {
    for (const close of closers.reverse()) { try { await close() } catch { /* already gone */ } }
  }
}

for (const theme of ['dark', 'light'] as const) await run(theme)
process.exit(0)
