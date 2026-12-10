// Scratch capture for the legacy-encoding diff change: seeds the visual
// daemon, points the "Inline file changes" checkpoint at CP949 commits,
// opens the edited-files diff, and screenshots it. KOKOD selects the
// daemon binary (baseline for Before, patched for After).
import { Database } from 'bun:sqlite'
import path from 'node:path'
import { launch } from '@gpuix/react/automation'
import { startDaemon, seed, DATA_DIR, CLIENT_DIR } from './fixture.ts'

const out = process.argv[2] ?? '/tmp/legacy-encoding.png'
const state = await startDaemon(true)
await seed(state)

const db = new Database(path.join(DATA_DIR, 'state.sqlite'))
db.exec('PRAGMA busy_timeout = 5000')
const thread = db.query("SELECT id, cwd FROM threads WHERE title = 'Inline file changes'").get() as { id: string; cwd: string }
const git = (args: string[], input?: Buffer) => {
  const result = Bun.spawnSync(['git', ...args], { cwd: thread.cwd, stdin: input, env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' } })
  if (result.exitCode) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}
const snapshot = (bytes: Buffer) => {
  const blob = git(['hash-object', '-w', '--stdin'], bytes)
  const tree = git(['mktree'], Buffer.from(`100644 blob ${blob}\tkr.txt\n`))
  return git(['commit-tree', tree], Buffer.from('Legacy encoding fixture\n'))
}
// 첫째 줄/둘째 줄 -> 첫째 줄/셋째 줄, stored in CP949.
const before = snapshot(Buffer.from('c3b9c2b020c1d90ab5d1c2b020c1d90a', 'hex'))
const after = snapshot(Buffer.from('c3b9c2b020c1d90abcc2c2b020c1d90a', 'hex'))
db.prepare('UPDATE checkpoints SET before_commit = ?1, after_commit = ?2 WHERE thread_id = ?3').run(before, after, thread.id)
db.close()

const app = await launch({
  command: 'bun',
  args: [path.join(import.meta.dir, '../src/main.tsx')],
  env: {
    GPUIX_BACKGROUND: '1',
    KOKO_APPEARANCE: 'dark',
    KOKO_DATA_DIR: DATA_DIR,
    KOKO_CLIENT_CONFIG_DIR: CLIENT_DIR,
    KOKO_GPUIX_THREAD: 'Inline file changes',
    KOKO_REDUCED_MOTION: '1',
    KOKO_URL: `ws://127.0.0.1:${state.port}/ws`,
    KOKO_TOKEN: state.token,
    KOKO_KEY_STORAGE: 'plaintext',
    ...(process.env.NAPI_RS_NATIVE_LIBRARY_PATH ? { NAPI_RS_NATIVE_LIBRARY_PATH: process.env.NAPI_RS_NATIVE_LIBRARY_PATH } : {}),
  },
})
await app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
await new Promise((r) => setTimeout(r, 2500))
// Dismiss the first-run Machines offer if it is up.
await app.getByTestId('network-intro-later').click().catch(() => {})
await app.getByTestId('offer-later').click().catch(() => {})
await new Promise((r) => setTimeout(r, 800))
await app.getByTestId('edited-files').waitFor({ timeoutMs: 30_000 })
const shot = async (path: string) => {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await app.mouse.move({ x: 600 + attempt, y: 400 })
      await new Promise((r) => setTimeout(r, 800))
      await app.screenshot({ path })
      return
    } catch {
      if (attempt === 7) throw new Error(`screenshot ${path} kept timing out`)
    }
  }
}
await shot('/tmp/legacy-debug.png')
await app.mouse.wheel({ x: 700, y: 400 }, 0, -3000)
await new Promise((r) => setTimeout(r, 1000))
await app.getByTestId('edited-file-kr.txt').click()
await new Promise((r) => setTimeout(r, 2000))
await app.mouse.move({ x: 1275, y: 815 })
await new Promise((r) => setTimeout(r, 400))
await shot(out)
await app.close()
console.log(`[legacy-encoding-shot] wrote ${out}`)
process.exit(0)
