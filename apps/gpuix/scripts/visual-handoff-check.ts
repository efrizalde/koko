// A live page handed from the chat to full screen and to a tab, and back (Windows): it must be drawn across its whole new
// box each time, with its state. A capture taken for the hand-off once left it at its old width. No OS input.
// Its own scratch daemon; never ~/.koko.
//   KOKOD=<kokod.exe> KOKO_GPUIX_RESOURCES=<folder with koko-webview.dll> bun scripts/visual-handoff-check.ts
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { Database } from 'bun:sqlite'
import { launch, outputDir } from '../native/check-harness.ts'
import { capture, findWindow, windowOf } from '../native/win-input.ts'
import { DATA_DIR, SCRATCH, connect, startDaemon, stopPid } from '../visual/fixture.ts'

if (process.platform !== 'win32') { console.log('visual-handoff-check: Windows only'); process.exit(0) }
const out = outputDir('visual-handoff')
const until = async (check: () => Promise<boolean> | boolean, label: string, ms = 30000) => { const end = Date.now() + ms; for (;;) { try { if (await check()) return } catch {} if (Date.now() > end) throw Error(`Timed out: ${label}`); await Bun.sleep(60) } }
const PAGE = `<!doctype html><meta charset="utf-8"><style>body{margin:0}#p{height:380px;background:rgb(200,0,0)}#p.on{background:rgb(0,200,0)}</style><div id="p"></div><script>document.getElementById('p').addEventListener('click',e=>e.currentTarget.classList.add('on'))</script>`

const BROWSER = '154.0.8037.92', installed = path.join(homedir(), '.koko/cache/html-preview', BROWSER), linked = path.join(DATA_DIR, 'cache/html-preview', BROWSER)
const state = await startDaemon(true)
process.on('exit', () => stopPid(state.daemonPid))
if (existsSync(installed) && !existsSync(linked)) { mkdirSync(path.dirname(linked), { recursive: true }); symlinkSync(installed, linked, 'junction') }
const client = await connect(state)
const workspace = path.join(SCRATCH, 'workspace')
mkdirSync(workspace, { recursive: true })
const project = await client.call('projects.add', { path: workspace, name: 'visual-handoff' })
const thread = await client.call('threads.create', { project_id: project.id, title: 'Visual hand-off', provider: { kind: 'claude-code', instance: 'default' } })
// A page needs a turn to belong to.
{
  const db = new Database(path.join(DATA_DIR, 'state.sqlite')), turn = crypto.randomUUID(), message = crypto.randomUUID()
  const insert = db.query('INSERT INTO events(thread_id,turn_id,at,kind,payload) VALUES (?,?,?,?,?)')
  for (const event of [
    { kind: 'turn_started', message_id: crypto.randomUUID(), message: { parts: [{ type: 'text', text: 'How did the release go?' }] } },
    { kind: 'assistant_message_completed', message_id: message, origin: { kind: 'root' }, text: 'It went out to every region.', thinking: null },
    { kind: 'turn_completed', stop_reason: 'completed', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 }, duration_ms: 1, terminal_message_id: message },
  ]) insert.run(thread.id, turn, new Date().toISOString(), event.kind, JSON.stringify(event))
  db.query('UPDATE threads SET last_seq=(SELECT MAX(seq) FROM events WHERE thread_id=?) WHERE id=?').run(thread.id, thread.id)
  db.close()
}
await client.call('threads.visuals.publish', { thread_id: thread.id, title: 'Release status', height: 380, html: PAGE })

const press = path.join(SCRATCH, 'press'); rmSync(press, { force: true })
const f = await launch(path.join(import.meta.dir, 'visual-scroll.fixture.ts'), {
  KOKO_OPAQUE: '1', KOKO_APPEARANCE: 'dark', KOKO_DATA_DIR: DATA_DIR, KOKO_URL: '', KOKO_CLIENT_CONFIG_DIR: path.join(SCRATCH, 'client'), KOKO_GPUIX_CREDENTIALS_DIR: path.join(SCRATCH, 'credentials'),
  KOKO_ENVIRONMENT_NAME: 'Development environment', KOKO_GPUIX_THREAD: thread.id, KOKO_VISUAL_SCROLL_PRESS: press, KOKO_WINDOW_SIZE: '1300x900',
})
const app = f.app
type Box = { x: number; y: number; width: number; height: number }
const has = async (id: string) => (await app.getByTestId(id).count()) > 0
const tap = async (id: string) => { await until(() => has(id), id); await app.getByTestId(id).click() }
let failed = false
try {
  await until(() => has('visual-live'), 'the page is live', 60_000)
  await Bun.sleep(1200)
  writeFileSync(press, '')
  const window = windowOf(findWindow(f.pid)), dpr = window.scale
  /** How wide the pressed page is drawn, against the box that shows it: the chat's is the narrowest one mounted, a tab's or the viewer's the widest. */
  const drawn = async (name: string) => {
    let got = 0, box: Box | undefined
    const look = async () => {
      const boxes = ((await app.getByTestId('visual-frame').all()) as { bounds?: Box }[]).flatMap(e => e.bounds ? [e.bounds] : []).sort((a, b) => a.width - b.width)
      box = name.includes('chat') ? boxes[0] : boxes.at(-1)
      if (!box) return false
      const shot = capture(window, `${out}/${name}.png`), y = Math.round((box.y + 200) * dpr)
      got = 0
      for (let x = 0; x < shot.width; x++) { const [r, g, b] = shot.at(x, y); if (r < 30 && g > 170 && b < 30) got++ }
      return Math.abs(got - box.width * dpr) <= 2
    }
    // Settled, not merely passing through the right size: the capture that shrank the page ended after the resize.
    await Bun.sleep(1500)
    const ok = await until(look, name, 3000).then(() => true, () => false)
    console.log(name, `drawn ${got}, box ${Math.round((box?.width ?? 0) * dpr)}`)
    assert.ok(ok, `${name}: the page fills its box`)
  }
  await drawn('0-chat')
  for (const round of [1, 2]) {
    await tap('visual-full-screen'); await drawn(`${round}-full-screen`)
    await tap('visual-viewer-close'); await drawn(`${round}-chat-after-full-screen`)
    await tap('visual-expand'); await drawn(`${round}-tab`)
    await tap('tab-chat'); await drawn(`${round}-chat-after-tab`)
  }
} catch (error) { failed = true; console.log(error); console.log(f.diagnostics().slice(-1500)) } finally { await f.close(); client.close?.() }
process.exit(failed ? 1 : 0)
