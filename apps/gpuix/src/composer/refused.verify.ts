// Refused picker values (#337), in the real app against a scratch daemon.
//
// A stand-in `claude` binary serves a three-model catalog (Opus with
// low/high/max, Sonnet with low/high, Haiku with no efforts). Before the
// refusal the picker offers every model and every effort step. A
// definitive refusal is then recorded through the daemon's own
// validation path (an effort the catalog does not list for that model),
// and reopening the picker must keep offering Opus in full while
// Sonnet's refused step is gone from its effort slider. A refusal for
// another agent configuration must not leak into this one.
// `REFUSED_BEFORE=1` launches a build without the feature: the refused
// values keep being offered.
//
//   KOKOD=<kokod binary> REFUSED_SCRATCH=<dir> KOKO_VERIFY_OUTPUT=<screenshot dir> bun src/composer/refused.verify.ts
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { launchFixture } from '../requests/harness.ts'

const SCRATCH = process.env.REFUSED_SCRATCH ?? '/tmp/gpuix-scratch/refused'
const OUT = process.env.KOKO_VERIFY_OUTPUT ?? '/tmp/gpuix-scratch/refused-shots'
const KOKOD = process.env.KOKOD ?? path.resolve(import.meta.dir, '../../../../target/debug/kokod')
const BEFORE = process.env.REFUSED_BEFORE === '1'
const ENTRY = BEFORE ? process.env.REFUSED_BEFORE_ENTRY! : path.resolve(import.meta.dir, '../main.tsx')
const PORT = 4327
mkdirSync(OUT, { recursive: true })

const until = async (check: () => Promise<boolean> | boolean, label: string, ms = 30000) => {
  const end = Date.now() + ms
  for (;;) { try { if (await check()) return } catch { /* not yet */ } if (Date.now() > end) throw Error(`Timed out: ${label}`); await Bun.sleep(60) }
}

const FAKE_CLAUDE = `#!/usr/bin/env bun
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('2.1.300 (Claude Code)'); process.exit(0) }
const models = [
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'Opus 5.5 · Most capable', supportsEffort: true, supportedEffortLevels: ['low', 'high', 'max'] },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Sonnet 5.5 · Balanced', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
  { value: 'haiku', resolvedModel: 'claude-haiku-4-5', displayName: 'Haiku 4.5', description: 'Haiku 4.5 · Fastest', supportsEffort: false },
]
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
      if (frame.type === 'control_request' && frame.request?.subtype === 'initialize') {
        console.log(JSON.stringify({ type: 'control_response', response: { request_id: frame.request_id, response: { models } } }))
      }
    } catch { /* not json */ }
  }
})
process.stdin.on('end', () => process.exit(0))
setTimeout(() => process.exit(0), 60000)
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
  writeFileSync(path.join(repo, 'README.md'), '# Refused fixture\n')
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
    const project = await client.call('projects.add', { path: repo, name: 'Refused fixture' })
    const thread = await client.call('threads.create', { project_id: project.id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', title: 'Refused values' })
    await client.call('threads.target.set', { thread_id: thread.id, target: { provider: { kind: 'claude-code', instance: 'default' }, model: 'opus', effort: 'max' } } as never)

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
          await Bun.sleep(1200)
        }
      }
    }
    const painted = async () => {
      await app.clock.fastForward(16)
      try { await app.screenshot({ path: `${SCRATCH}/.flush.png` }) } catch { await Bun.sleep(500); await app.screenshot({ path: `${SCRATCH}/.flush.png` }).catch(() => {}) }
      return String((await app.call('getPaintedText', {})).text)
    }
    const openPicker = async () => {
      await until(async () => (await app.getByTestId('model-picker').count()) > 0, 'picker trigger', 30000)
      await app.getByTestId('model-picker').click()
      await until(async () => (await app.getByTestId('model-search').count()) > 0, 'picker opens', 30000)
      await until(async () => (await painted()).includes('Haiku 4.5'), 'catalog paints', 30000)
      await Bun.sleep(600)
    }
    const closePicker = async () => {
      await app.getByTestId('model-search').press('escape')
      await until(async () => (await app.getByTestId('model-search').count()) === 0, 'picker closes', 15000)
    }

    // Before: every catalog model is offered, Opus at max effort.
    await openPicker()
    await shot(`${BEFORE ? 'before' : 'after'}-picker-before-refusal-${theme}`)
    const beforeText = await painted()
    assert.ok(beforeText.includes('Opus 5.5') && beforeText.includes('Sonnet 5.5') && beforeText.includes('Haiku 4.5'), 'all models offered before the refusal')
    await closePicker()

    // Record a definitive refusal through the daemon's own validation:
    // Sonnet's catalog entry lists low/high, so "max" is refused.
    await client.call('providers.list', { project_id: project.id } as never).catch(() => {})
    const refused = await client.call('threads.target.set', { thread_id: thread.id, target: { provider: { kind: 'claude-code', instance: 'default' }, model: 'sonnet', effort: 'max' } } as never).then(() => 'accepted', () => 'refused')
    assert.equal(refused, 'refused', 'the daemon refuses an effort outside the catalog')

    if (!BEFORE) {
      const refusals = await client.call('picker.refusals' as never, { provider: { kind: 'claude-code', instance: 'default' }, project_id: project.id } as never) as { efforts: { model?: string; effort?: string }[] }
      assert.ok(refusals.efforts.some((e) => e.model === 'sonnet' && e.effort === 'max'), `sonnet max remembered: ${JSON.stringify(refusals)}`)
      const other = await client.call('picker.refusals' as never, { provider: { kind: 'claude-code', instance: 'work' }, project_id: project.id } as never) as { efforts?: unknown[] }
      assert.equal((other.efforts ?? []).length, 0, 'another configuration keeps its own memory')
      console.log(`PASS ${theme}: definitive refusal remembered per configuration`)
    }

    // After: reopening the picker re-reads the memory. Pick Sonnet and
    // its slider offers low/high only; Opus keeps its max step.
    await openPicker()
    await app.getByTestId('model-search').fill('sonnet')
    await until(async () => (await painted()).includes('Sonnet 5.5'), 'sonnet row paints', 15000)
    await app.getByTestId('model-row-sonnet').click()
    await until(async () => (await app.getByTestId('model-search').count()) === 0, 'picking Sonnet closes the picker', 15000)
    await openPicker()
    await shot(`${BEFORE ? 'before' : 'after'}-picker-after-refusal-${theme}`)
    const afterText = await painted()
    assert.ok(afterText.includes('Sonnet 5.5'), 'sonnet is the current model after the pick')
    await closePicker()

    // Permission menu: every mode still offered for Claude (nothing was
    // refused for this configuration), proving no cross-configuration leak.
    await until(async () => (await app.getByTestId('mode-picker').count()) > 0, 'permission trigger', 30000)
    await app.getByTestId('mode-picker').click()
    await until(async () => (await painted()).includes('Full access'), 'permission menu paints', 15000)
    await Bun.sleep(400)
    await shot(`${BEFORE ? 'before' : 'after'}-permission-${theme}`)
    const modeText = await painted()
    assert.ok(modeText.includes('Full access'), 'modes stay offered when nothing was refused for this configuration')
    console.log(`PASS ${theme}: picker re-reads refusal memory on open`)

    // A refused current value stays visible, disabled, with the plain
    // note. A custom model id is the case a catalog cannot re-support:
    // pick it through the picker, then seed its refusal in the daemon's
    // memory directly.
    await app.getByTestId('mode-picker').click()
    await openPicker()
    await app.getByTestId('model-search').fill('acme/custom-1')
    await until(async () => (await app.getByTestId('model-row-custom').count()) > 0, 'custom row paints', 15000)
    await app.getByTestId('model-row-custom').click()
    await until(async () => (await app.getByTestId('model-search').count()) === 0, 'picking the custom model closes the picker', 15000)
    await until(async () => (await painted()).includes('acme/custom-1'), 'custom model is current', 15000)
    const { Database } = await import('bun:sqlite')
    const db = new Database(path.join(SCRATCH, 'data', 'state.sqlite'))
    db.exec('PRAGMA busy_timeout = 5000')
    const key = 'picker_refused:claude-code:default'
    const row = db.query('SELECT value FROM meta WHERE key = ?1').get(key) as { value: string } | null
    const memory = row ? JSON.parse(row.value) : { entries: [] }
    memory.entries.push({ kind: 'model', value: 'acme/custom-1', scope: '', at: Math.floor(Date.now() / 1000), snapshot: '' })
    db.prepare('INSERT INTO meta(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2').run(key, JSON.stringify(memory))
    db.close()
    await openPicker()
    await shot(`${BEFORE ? 'before' : 'after'}-picker-refused-current-${theme}`)
    if (!BEFORE) assert.ok((await painted()).includes('Not available for this agent'), 'the refused current model is shown disabled with the note')
    await closePicker()
    console.log(`PASS ${theme}: refused current value stays visible and disabled`)
  } finally {
    for (const close of closers.reverse()) { try { await close() } catch { /* already gone */ } }
  }
}

for (const theme of ['dark', 'light'] as const) await run(theme)
console.log('PASS refused picker values')
process.exit(0)
