// Fork from a turn (#277), in the real app against a scratch daemon.
//
// A stand-in `claude` answers three prompts, so the thread has three settled
// turns with checkpoints. The middle turn's footer offers "Fork from here";
// the dialog defaults to a new worktree and warns on the same-folder tile.
// Confirming opens the fork: history through the middle turn, a boundary
// naming the source, and the fork continues below it after a new send. The
// source keeps all three turns.
//
//   KOKOD=<kokod binary> FORK_SCRATCH=<dir> KOKO_VERIFY_OUTPUT=<screenshot dir> bun src/transcript/fork.verify.ts
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { launchFixture } from '../requests/harness.ts'

const SCRATCH = process.env.FORK_SCRATCH ?? '/tmp/gpuix-scratch/fork'
const OUT = process.env.KOKO_VERIFY_OUTPUT ?? '/tmp/gpuix-scratch/fork-shots'
const KOKOD = process.env.KOKOD ?? path.resolve(import.meta.dir, '../../../../target/debug/kokod')
const ENTRY = path.resolve(import.meta.dir, '../main.tsx')
const PORT = 4331
mkdirSync(OUT, { recursive: true })

const until = async (check: () => Promise<boolean> | boolean, label: string, ms = 60000) => {
  const end = Date.now() + ms
  for (;;) { try { if (await check()) return } catch { /* not yet */ } if (Date.now() > end) throw Error(`Timed out: ${label}`); await Bun.sleep(80) }
}

const FAKE_CLAUDE = `#!/usr/bin/env bun
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.300 (Claude Code)'); process.exit(0) }
if (args.includes('-p')) process.exit(0)
const sessionArg = args.find(a => a.startsWith('--session-id=') || a.startsWith('--resume='))
const session = sessionArg?.split('=')[1] ?? crypto.randomUUID()
const write = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
const ANSWERS = [
  'Here is the release checklist: build, sign, notarize, publish, and announce. Each step has an owner and a fallback.',
  'Added the rollback step: if the smoke checks fail, restore the previous build and reopen the release thread.',
  'Summary: build and sign, smoke-check, roll back on failure, then publish and announce.',
]
let n = 0
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let at
  while ((at = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1)
    if (!line.trim()) continue
    try {
      const frame = JSON.parse(line)
      if (frame.type === 'control_request') {
        write({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { commands: [], models: [] } } })
      } else if (frame.type === 'user') {
        n++
        const prompt = JSON.stringify(frame.message ?? frame)
        const text = prompt.includes('staging rollout')
          ? 'Continuing in the fork: the staging rollout goes first, then production once staging is green.'
          : ANSWERS[n - 1] ?? 'Continuing in the fork: the staging rollout goes first, then production once staging is green.'
        write({ type: 'system', subtype: 'init', session_id: session, model: 'claude-fake' })
        write({ type: 'assistant', session_id: session, parent_tool_use_id: null, message: { id: 'msg_' + n + '_' + crypto.randomUUID(), role: 'assistant', model: 'claude-fake', content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 20 } } })
        write({ type: 'result', subtype: 'success', session_id: session, duration_ms: 900, total_cost_usd: 0, usage: { input_tokens: 10, output_tokens: 20 }, is_error: false })
      }
    } catch { /* not json */ }
  }
})
process.stdin.on('end', () => process.exit(0))
setTimeout(() => process.exit(0), 120000)
`

function startDaemon(): ChildProcess {
  const dir = path.join(SCRATCH, 'data')
  mkdirSync(dir, { recursive: true }); mkdirSync(path.join(SCRATCH, 'home'), { recursive: true })
  return spawn(KOKOD, ['--data-dir', dir, '--port', String(PORT)], {
    env: { HOME: path.join(SCRATCH, 'home'), PATH: `${path.join(SCRATCH, 'bin')}:${process.env.PATH ?? ''}`, KOKO_HEADLESS: '1' },
    stdio: ['ignore', 'ignore', openSync(path.join(SCRATCH, 'daemon.log'), 'a')],
  })
}

async function run(theme: 'dark' | 'light') {
  rmSync(SCRATCH, { recursive: true, force: true }); mkdirSync(path.join(SCRATCH, 'bin'), { recursive: true })
  writeFileSync(path.join(SCRATCH, 'bin', 'claude'), FAKE_CLAUDE); chmodSync(path.join(SCRATCH, 'bin', 'claude'), 0o755)
  const repo = path.join(SCRATCH, 'repo')
  mkdirSync(repo, { recursive: true })
  writeFileSync(path.join(repo, 'README.md'), '# Fork fixture\n')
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
    const project = await client.call('projects.add', { path: repo, name: 'Fork fixture' })
    const thread = await client.call('threads.create', { project_id: project.id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', title: 'Release plan' })
    const prompts = ['Plan the release checklist', 'Add the rollback step', 'Summarize the plan']
    for (const prompt of prompts) {
      await client.call('threads.send', { thread_id: thread.id, message: { parts: [{ type: 'text', text: prompt }] } })
      await until(async () => {
        const got = await client.call('threads.get', { thread_id: thread.id })
        return got.thread.status === 'idle' && got.transcript.filter((e) => e.role === 'turn_summary').length >= prompts.indexOf(prompt) + 1
      }, `turn settles: ${prompt}`)
    }
    // Let the last checkpoint land so the worktree fork has its start commit.
    await until(async () => (await client.call('threads.checkpoints', { thread_id: thread.id })).checkpoints.every((c) => c.after), 'checkpoints land')

    const clientDir = path.join(SCRATCH, 'client'), creds = path.join(SCRATCH, 'credentials')
    mkdirSync(clientDir, { recursive: true }); mkdirSync(creds, { recursive: true })
    const f = await launchFixture(ENTRY, {
      GPUIX_BACKGROUND: '1', KOKO_OPAQUE: '1', KOKO_APPEARANCE: theme, KOKO_REDUCED_MOTION: '1', KOKO_NO_ACTIVATE: '1', KOKO_HEADLESS: '1',
      KOKO_DATA_DIR: path.join(SCRATCH, 'data'), KOKO_CLIENT_CONFIG_DIR: clientDir, KOKO_GPUIX_CREDENTIALS_DIR: creds,
      KOKO_URL: '', KOKO_TOKEN: '', KOKO_GPUIX_THREAD: thread.id,
    })
    closers.push(() => f.close())
    const app = f.app
    await app.getByTestId('app-ready').waitFor({ timeoutMs: 60000 })
    const shot = async (name: string) => {
      for (let attempt = 0; ; attempt++) {
        try { await app.screenshot({ path: `${OUT}/${name}.png` }); return } catch (error) {
          if (attempt >= 6) throw error
          await Bun.sleep(3000)
        }
      }
    }
    const painted = async () => {
      await app.clock.fastForward(16)
      try { await app.screenshot({ path: `${SCRATCH}/.flush.png` }) } catch { await Bun.sleep(500); await app.screenshot({ path: `${SCRATCH}/.flush.png` }).catch(() => {}) }
      return String((await app.call('getPaintedText', {})).text)
    }
    const forkButtons = async () => (await app.getByTestId('answer-fork').all()).filter((n) => n.bounds).sort((a, b) => a.bounds!.y - b.bounds!.y)

    await until(async () => (await painted()).includes('Summary: build and sign'), 'third answer paints')
    await until(async () => (await forkButtons()).length >= 3, 'fork actions paint')
    await Bun.sleep(600)
    await shot(`after-turns-${theme}`)

    // Fork from the middle turn.
    const middle = (await forkButtons())[1]
    await app.mouse.click({ x: middle.bounds!.x + middle.bounds!.width / 2, y: middle.bounds!.y + middle.bounds!.height / 2 })
    await app.getByTestId('fork-from-turn-dialog').waitFor({ timeoutMs: 15000 })
    await until(async () => (await painted()).includes('New worktree'), 'dialog paints')
    await app.clock.fastForward(1000)
    await Bun.sleep(800)
    await shot(`after-dialog-${theme}`)
    const dialogText = await painted()
    assert.ok(dialogText.includes('Fork from here'), 'dialog titles the turn fork')
    assert.ok(dialogText.includes('Same folder'), 'same-folder choice offered')

    await app.getByTestId('fork-local').click()
    await until(async () => (await painted()).includes('edits can collide'), 'collision warning paints')
    await app.clock.fastForward(1000)
    await Bun.sleep(800)
    await shot(`after-dialog-local-${theme}`)
    await app.getByTestId('fork-worktree').click()
    await Bun.sleep(300)
    await app.getByTestId('fork-from-turn-confirm').click()

    await until(async () => (await painted()).includes('Release plan (fork)'), 'fork opens')
    const listed = await client.call('threads.list', {})
    const forkThread = (listed.threads ?? listed).find((t: any) => t.title.includes('(fork)'))
    if (!forkThread) throw Error('fork thread not listed')
    const forkSnapshot = await client.call('threads.get', { thread_id: forkThread.id })
    if (forkSnapshot.transcript.at(-1)?.role !== 'forked') throw Error('fork snapshot does not end at the boundary')
    await until(async () => (await painted()).includes('Forked from'), 'boundary paints')
    await until(async () => (await app.getByTestId('thread-forked').count()) > 0, 'boundary row mounts')
    await until(async () => (await app.getByTestId('user-bubble').count()) >= 2, 'copied user bubbles mount')
    await Bun.sleep(3000)
    await shot(`after-boundary-${theme}`)
    const boundaryText = await painted()
    assert.ok(boundaryText.includes('Forked from “Release plan”'), 'boundary names the source')
    assert.ok(boundaryText.includes('Added the rollback step'), 'middle turn copied')
    assert.ok(!boundaryText.includes('Summary: build and sign'), 'later turn stayed out')

    // The fork continues below the boundary.
    const threads = (await client.call('threads.list', {})).threads
    const fork = threads.find((t) => t.forked_from)
    assert.ok(fork, 'fork thread exists')
    assert.equal(fork.forked_from!.thread_id, thread.id)
    assert.ok(fork.worktree, 'worktree fork got its own worktree')
    await client.call('threads.send', { thread_id: fork.id, message: { parts: [{ type: 'text', text: 'Continue with the staging rollout' }] } })
    await until(async () => (await painted()).includes('Continuing in the fork'), 'fork continuation paints')
    await Bun.sleep(600)
    await shot(`after-continued-${theme}`)

    // The source kept all three turns and no lineage.
    const source = await client.call('threads.get', { thread_id: thread.id })
    assert.equal(source.transcript.filter((e) => e.role === 'user').length, 3, 'source turns intact')
    assert.ok(!source.thread.forked_from, 'source has no lineage')
    const forkGet = await client.call('threads.get', { thread_id: fork.id })
    assert.ok(forkGet.transcript.some((e) => e.role === 'forked'), 'boundary entry persists in the fork transcript')
    console.log(`PASS ${theme}: fork from the middle turn, boundary, continuation, source untouched`)
  } finally {
    for (const close of closers.reverse()) await close()
  }
}

for (const theme of ['dark', 'light'] as const) await run(theme)
process.exit(0)
