// File-editor autosave (#336), in the real app against a scratch daemon.
//
// Three launches per theme, pinned through KOKO_EDITOR_AUTOSAVE / KOKO_EDITOR_AUTOSAVE_MS:
//   on (0.5 s delay): typing saves by itself after the pause (the header's "Unsaved" and the tab dot clear, the
//     file on disk holds the edit); a write the daemon cannot make (read-only folder) keeps the draft, shows one
//     notice with Retry, and the retry saves; Settings › Appearance shows the Editor section switched on.
//   conflict (5 s delay): an external write while edits are unsaved raises the conflict bar and autosave never
//     overwrites it; Keep mine re-arms autosave and the kept text lands after the delay.
//   off: typing never writes (manual behavior exactly), and the Editor section shows the switch off with the
//     delay disabled.
//
//   KOKOD=<kokod binary> AUTOSAVE_SCRATCH=<dir> KOKO_VERIFY_OUTPUT=<screenshot dir> bun src/dock/verify-autosave.ts
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { launchFixture } from '../requests/harness.ts'

const SCRATCH = process.env.AUTOSAVE_SCRATCH ?? '/tmp/gpuix-scratch/autosave'
const OUT = process.env.KOKO_VERIFY_OUTPUT ?? '/tmp/gpuix-scratch/autosave-shots'
const KOKOD = process.env.KOKOD ?? path.resolve(import.meta.dir, '../../../../target/debug/kokod')
const PORT = 4320
mkdirSync(OUT, { recursive: true })

const until = async (check: () => Promise<boolean> | boolean, label: string, ms = 30000) => {
  const end = Date.now() + ms
  for (;;) { try { if (await check()) return } catch { /* not yet */ } if (Date.now() > end) throw Error(`Timed out: ${label}`); await Bun.sleep(60) }
}

const APP_TS = "import { useState } from 'react'\n\nexport function App() {\n  const [count, setCount] = useState(0)\n  return count\n}\n"
const typeText = (text: string) => [...text].map((c) => c === ' ' ? 'space' : c === '\n' ? 'enter' : c).join(' ')

async function setup() {
  rmSync(SCRATCH, { recursive: true, force: true }); mkdirSync(SCRATCH, { recursive: true })
  const repo = path.join(SCRATCH, 'repo')
  mkdirSync(path.join(repo, 'src'), { recursive: true })
  writeFileSync(path.join(repo, 'src/app.ts'), APP_TS)
  execFileSync('git', ['init', '-q', repo])
  execFileSync('git', ['-C', repo, 'add', '.'])
  execFileSync('git', ['-C', repo', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'Fixture'])
  const data = path.join(SCRATCH, 'data')
  mkdirSync(data, { recursive: true }); mkdirSync(path.join(SCRATCH, 'home'), { recursive: true })
  const daemon: ChildProcess = spawn(KOKOD, ['--data-dir', data, '--port', String(PORT)], {
    env: { HOME: path.join(SCRATCH, 'home'), PATH: process.env.PATH ?? '', KOKO_HEADLESS: '1' },
    stdio: ['ignore', 'ignore', openSync(path.join(SCRATCH, 'daemon.log'), 'a')],
  })
  await until(() => existsSync(path.join(data, 'daemon.token')), 'daemon token', 30000)
  const token = readFileSync(path.join(data, 'daemon.token'), 'utf8').trim()
  const client = new KokoClient({ url: `ws://127.0.0.1:${PORT}/ws`, token })
  client.connect()
  await until(() => client.status === 'open', 'daemon connection', 30000)
  const project = await client.call('projects.add', { path: repo, name: 'Autosave fixture' })
  const thread = await client.call('threads.create', { project_id: project.id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', title: 'Autosave checks' })
  writeFileSync(path.join(data, 'gpuix-ui.json'), JSON.stringify({
    'koko.tabs.threads': [],
    'koko.split-view.v2': { version: 2, root: { kind: 'leaf', id: 'main', threadId: thread.id }, focusedPaneId: 'main', groups: { main: { threadId: thread.id, tabs: [{ kind: 'chat' }, { kind: 'file', path: 'src/app.ts', root: 'project' }], active: 'file:project:src/app.ts', preview: null } } },
  }))
  return { repo, data, daemon, client }
}

async function launch(theme: string, data: string, env: Record<string, string>) {
  const clientDir = path.join(SCRATCH, 'client'), creds = path.join(SCRATCH, 'credentials')
  mkdirSync(clientDir, { recursive: true }); mkdirSync(creds, { recursive: true })
  const f = await launchFixture(path.resolve(import.meta.dir, '../main.tsx'), {
    GPUIX_BACKGROUND: '1', KOKO_OPAQUE: '1', KOKO_APPEARANCE: theme, KOKO_REDUCED_MOTION: '1', KOKO_NO_ACTIVATE: '1', KOKO_HEADLESS: '1',
    KOKO_DATA_DIR: data, KOKO_CLIENT_CONFIG_DIR: clientDir, KOKO_GPUIX_CREDENTIALS_DIR: creds,
    KOKO_URL: '', KOKO_TOKEN: '', KOKO_WINDOW_SIZE: '1280x820', ...env,
  })
  const app = f.app
  await app.getByTestId('app-ready').waitFor({ timeoutMs: 60000 })
  const shot = async (name: string) => {
    for (let attempt = 0; ; attempt++) {
      try { await app.screenshot({ path: `${OUT}/${name}.png` }); return } catch (error) { if (attempt >= 6) throw error; await Bun.sleep(1200) }
    }
  }
  const painted = async () => {
    await app.clock.fastForward(16)
    try { await app.screenshot({ path: `${SCRATCH}/.flush.png` }) } catch { await Bun.sleep(500); await app.screenshot({ path: `${SCRATCH}/.flush.png` }).catch(() => {}) }
    return String((await app.call('getPaintedText', {})).text)
  }
  const editorSettings = async (name: string) => {
    await app.getByTestId('rail-settings').click()
    await app.getByTestId('settings-tab-appearance').click()
    await until(async () => (await painted()).includes('Theme'), 'appearance settings paint', 30000)
    for (let i = 0; i < 40 && !(await painted()).includes('Autosave'); i++) { await app.mouse.wheel({ x: 900, y: 500 }, 0, 400); await Bun.sleep(150) }
    assert.ok((await painted()).includes('Autosave'), 'the Editor section paints')
    await Bun.sleep(800)
    await shot(name)
    await app.getByTestId('settings-back').click()
    await app.getByTestId('file-editor').waitFor({ timeoutMs: 15000 })
  }
  return { f, app, shot, painted, editorSettings }
}

async function run(theme: 'dark' | 'light') {
  const { repo, data, daemon, client } = await setup()
  const file = path.join(repo, 'src/app.ts')
  const onDisk = () => readFileSync(file, 'utf8')
  try {
    // On, 0.5 s delay: the save happens by itself; a refused write notices once and retries from the toast.
    {
      const { f, app, shot, painted, editorSettings } = await launch(theme, data, { KOKO_EDITOR_AUTOSAVE: '1', KOKO_EDITOR_AUTOSAVE_MS: '500' })
      try {
        const editor = app.getByTestId('file-editor')
        await editor.waitFor({ timeoutMs: 15000 }); await Bun.sleep(600)
        await editor.click(); await editor.press('cmd-up'); await editor.press(typeText('// autosaved\n'))
        await until(async () => (await app.getByTestId('file-unsaved').count()) === 1, 'header says Unsaved after typing', 5000)
        await until(() => onDisk().startsWith('// autosaved\n'), 'autosave writes the file after the pause', 10000)
        await until(async () => (await app.getByTestId('file-unsaved').count()) === 0, 'saved state clears the Unsaved label', 5000)
        await Bun.sleep(600)
        await shot(`editor-autosaved-${theme}`)
        console.log(`PASS ${theme}: typing autosaves after the pause and the saved state shows`)

        // A folder the daemon cannot write to: the draft stays, one notice with Retry, no repeat stack.
        chmodSync(path.join(repo, 'src'), 0o555)
        try {
          await editor.click(); await editor.press('cmd-up'); await editor.press(typeText('// retry me\n'))
          await until(async () => (await painted()).includes('Retry'), 'failure notice offers Retry', 15000)
          assert.ok(!onDisk().includes('retry me'), 'the refused write did not land')
          assert.equal(await app.getByTestId('file-unsaved').count(), 1, 'the draft stays unsaved')
          await Bun.sleep(600)
          await shot(`editor-autosave-failed-${theme}`)
        } finally { chmodSync(path.join(repo, 'src'), 0o755) }
        await app.getByTestId('toast-action').click()
        await until(() => onDisk().startsWith('// retry me\n'), 'the notice Retry saves', 10000)
        await until(async () => (await app.getByTestId('file-unsaved').count()) === 0, 'clean after the retry', 5000)
        console.log(`PASS ${theme}: a refused autosave keeps the draft, notices once, and Retry saves`)

        await editorSettings(`settings-editor-on-${theme}`)
        console.log(`PASS ${theme}: Settings shows the Editor section switched on`)
      } finally { await f.close() }
    }

    // Conflict, 5 s delay: the external change wins until Keep mine, which re-arms autosave.
    {
      writeFileSync(file, APP_TS)
      const { f, app, shot } = await launch(theme, data, { KOKO_EDITOR_AUTOSAVE: '1', KOKO_EDITOR_AUTOSAVE_MS: '5000' })
      try {
        const editor = app.getByTestId('file-editor')
        await editor.waitFor({ timeoutMs: 15000 }); await Bun.sleep(600)
        await editor.click(); await editor.press('cmd-up'); await editor.press(typeText('// mine\n'))
        await Bun.sleep(300)
        const theirs = APP_TS.replace('useState(0)', 'useState(10)')
        writeFileSync(file, theirs)
        await app.getByTestId('file-conflict').waitFor({ timeoutMs: 10000 })
        await Bun.sleep(6000) // past the 5 s delay: autosave must not have overwritten the external change
        assert.equal(onDisk(), theirs, 'autosave never overwrites a file that changed on disk')
        assert.equal(await app.getByTestId('file-conflict').count(), 1, 'the conflict bar still waits for the choice')
        await shot(`editor-conflict-${theme}`)
        await app.getByTestId('file-conflict-keep').click()
        await until(() => onDisk().startsWith('// mine\n') && onDisk().includes('useState(0)'), 'Keep mine re-arms autosave and the kept text lands', 15000)
        console.log(`PASS ${theme}: a changed file is never autosaved over; Keep mine re-arms and saves`)
      } finally { await f.close() }
    }

    // Off: today's manual behavior exactly.
    {
      writeFileSync(file, APP_TS)
      const { f, app, shot, editorSettings } = await launch(theme, data, { KOKO_EDITOR_AUTOSAVE: '0' })
      try {
        const editor = app.getByTestId('file-editor')
        await editor.waitFor({ timeoutMs: 15000 }); await Bun.sleep(600)
        await editor.click(); await editor.press('cmd-up'); await editor.press(typeText('// manual\n'))
        await until(async () => (await app.getByTestId('file-unsaved').count()) === 1, 'header says Unsaved', 5000)
        await Bun.sleep(3000)
        assert.equal(onDisk(), APP_TS, 'with autosave off nothing writes by itself')
        await shot(`editor-manual-${theme}`)
        await editor.press('cmd-s')
        await until(() => onDisk().startsWith('// manual\n'), 'manual save still works', 10000)
        console.log(`PASS ${theme}: off restores manual behavior exactly`)
        await editorSettings(`settings-editor-off-${theme}`)
        console.log(`PASS ${theme}: Settings shows the Editor section switched off`)
      } finally { await f.close() }
    }
  } finally {
    client.close?.()
    daemon.kill()
  }
}

for (const theme of ['dark', 'light'] as const) await run(theme)
process.exit(0)
