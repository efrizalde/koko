// A live page while the chat scrolls (Windows): the page is pressed once, so it no longer looks like the daemon's
// picture, then the chat scrolls at reading, quick and flick speed while the composed window is captured. Reports, per
// speed, how many frames showed the page's old state, how many lost the page while its row was on screen, and how far
// the page sat from its row. Its own scratch daemon; never ~/.koko.
//   KOKOD=<kokod.exe> KOKO_GPUIX_RESOURCES=<folder with koko-webview.dll> bun scripts/visual-scroll-check.ts [--report] [--stall]
// `--stall` keeps the app's JS busy half of the time: only a page the renderer moves itself stays on its row then.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { Database } from 'bun:sqlite'
import { DATA_DIR, SCRATCH, connect, startDaemon, stopPid } from '../visual/fixture.ts'
import { launch, outputDir } from '../native/check-harness.ts'
import { findWindow, postWheel, windowOf } from '../native/win-input.ts'
import type { ScrollCapture, ScrollFrame } from './visual-scroll.worker.ts'

if (process.platform !== 'win32') { console.log('visual-scroll-check: Windows only'); process.exit(0) }
const report = process.argv.includes('--report'), stall = process.argv.includes('--stall')
const out = outputDir('visual-scroll')
const until = async (check: () => Promise<boolean> | boolean, label: string, ms = 30000) => { const end = Date.now() + ms; for (;;) { try { if (await check()) return } catch {} if (Date.now() > end) throw Error(`Timed out: ${label}`); await Bun.sleep(50) } }
const PAGE = `<!doctype html><meta charset="utf-8"><style>body{margin:0}#p{height:280px;background:rgb(200,0,0)}#p.on{background:rgb(0,200,0)}</style><div id="p"></div><script>document.getElementById('p').addEventListener('click',e=>e.currentTarget.classList.add('on'))</script>`

const BROWSER = '154.0.8037.92', installed = path.join(homedir(), '.koko/cache/html-preview', BROWSER), linked = path.join(DATA_DIR, 'cache/html-preview', BROWSER)
const state = await startDaemon(true)
process.on('exit', () => stopPid(state.daemonPid))
if (existsSync(installed) && !existsSync(linked)) { mkdirSync(path.dirname(linked), { recursive: true }); symlinkSync(installed, linked, 'junction') }
const client = await connect(state)
const workspace = path.join(SCRATCH, 'workspace')
mkdirSync(workspace, { recursive: true })
const project = await client.call('projects.add', { path: workspace, name: 'visual-scroll' })
const thread = await client.call('threads.create', { project_id: project.id, title: 'Visual scroll', provider: { kind: 'claude-code', instance: 'default' } })
const prose = Array.from({ length: 6 }, (_, i) => `Paragraph ${i + 1}: the release went out to every region and latency held under budget through the evening peak, with no pages and one retried deploy.`).join('\n\n')
const seed = (count: number) => {
  const db = new Database(path.join(DATA_DIR, 'state.sqlite'))
  db.transaction(() => {
    const insert = db.query('INSERT INTO events(thread_id,turn_id,at,kind,payload) VALUES (?,?,?,?,?)')
    for (let n = 0; n < count; n++) {
      const turn = crypto.randomUUID(), message = crypto.randomUUID()
      for (const event of [
        { kind: 'turn_started', message_id: crypto.randomUUID(), message: { parts: [{ type: 'text', text: 'How did the release go?' }] } },
        { kind: 'assistant_message_completed', message_id: message, origin: { kind: 'root' }, text: prose, thinking: null },
        { kind: 'turn_completed', stop_reason: 'completed', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 }, duration_ms: 1, terminal_message_id: message },
      ]) insert.run(thread.id, turn, new Date().toISOString(), event.kind, JSON.stringify(event))
    }
    db.query('UPDATE threads SET last_seq=(SELECT MAX(seq) FROM events WHERE thread_id=?) WHERE id=?').run(thread.id, thread.id)
  })(); db.close()
}
seed(8)
await client.call('threads.visuals.publish', { thread_id: thread.id, title: 'Release status', height: 280, html: PAGE })
seed(3)

const press = path.join(SCRATCH, 'press'); rmSync(press, { force: true })
const f = await launch(path.join(import.meta.dir, 'visual-scroll.fixture.ts'), {
  KOKO_OPAQUE: '1', KOKO_APPEARANCE: 'dark', KOKO_DATA_DIR: DATA_DIR, KOKO_URL: '', KOKO_CLIENT_CONFIG_DIR: path.join(SCRATCH, 'client'), KOKO_GPUIX_CREDENTIALS_DIR: path.join(SCRATCH, 'credentials'),
  KOKO_ENVIRONMENT_NAME: 'Development environment', KOKO_GPUIX_THREAD: thread.id, KOKO_VISUAL_SCROLL_PRESS: press, KOKO_WINDOW_SIZE: '1100x900', ...(stall ? { KOKO_VISUAL_SCROLL_STALL: '1' } : {}),
})
const app = f.app
type Box = { x: number; y: number; width: number; height: number }
const figure = async () => ((await app.getByTestId('visual-figure').all()) as { bounds?: Box }[])[0]?.bounds
const wheel = (dy: number) => app.getByTestId('transcript').wheel(0, dy)
const worker = new Worker(new URL('./visual-scroll.worker.ts', import.meta.url).href)
let every = false
const take = () => new Promise<ScrollFrame[]>(resolve => {
  worker.onmessage = (event: MessageEvent<ScrollCapture>) => { every = event.data.every; resolve(event.data.frames) }
  worker.postMessage({ op: 'take' })
})
const record = async (run: () => Promise<void>) => { await take(); await run(); await Bun.sleep(700); return take() }
let failed = false
try {
  await app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
  await until(async () => (await app.getByTestId('transcript').count()) > 0, 'the transcript')
  await Bun.sleep(1500)
  const center = () => until(async () => { const b = await figure(); if (b && b.y > 200 && b.y < 420) return true; await wheel(b && b.y > 420 ? -90 : 160); await Bun.sleep(60); return false }, 'the figure is on screen', 40_000)
  await center()
  await until(async () => (await app.getByTestId('visual-live').count()) > 0, 'the page is live')
  await Bun.sleep(1500)
  writeFileSync(press, '')
  await Bun.sleep(800)
  const box = (await figure())!
  const window = windowOf(findWindow(f.pid)), turn = (dy: number) => postWheel(window, box.x + box.width + 14, 400, dy)
  worker.postMessage({ op: 'start', pid: f.pid, captionX: Math.round(box.x + 22), width: 80 })
  // A still window may give the recorder no frame at all: move it and put it back until one arrives.
  let rest: ScrollFrame | undefined
  await until(async () => { rest = (await record(async () => { turn(-40); await Bun.sleep(200); turn(40) })).at(-1); return !!rest }, 'the window is recorded', 15_000)
  assert.ok(rest)
  console.log('at rest', JSON.stringify(rest), every ? 'every composed frame' : 'sampled')
  assert.equal(rest.state, 'fresh', 'the pressed page is on screen')
  const gap = rest.caption - rest.bottom
  // The composer covers the caption, and cuts the page, below here.
  const covered = ((await app.getByTestId('composer-overlay').all()) as { bounds?: Box }[])[0]!.bounds!.y - gap - 16
  const results: Record<string, unknown> = {}
  for (const [name, step, count] of [['reading', 20, 24], ['quick', 90, 8], ['flick', 600, 6]] as const) {
    await center(); await Bun.sleep(700)
    const frames = await record(async () => {
      for (let round = 0; round < 3; round++) for (const sign of [-1, 1]) for (let i = 0; i < count; i++) { turn(sign * step); await Bun.sleep(16) }
    })
    const seen = frames.filter(frame => frame.state !== 'none')
    // Only a page wholly on screen can be compared with the caption under it, and only while the chat moves.
    const whole = seen.filter(frame => frame.caption > 0 && frame.top > 60 && frame.bottom - frame.top > 279 && frame.bottom < covered)
    const moving = whole.filter((frame, i) => i > 0 && frame.caption !== whole[i - 1]!.caption)
    const drift = moving.map(frame => Math.abs(frame.caption - frame.bottom - gap)).sort((a, b) => a - b)
    const flips = frames.filter((frame, i) => i > 0 && frame.state !== frames[i - 1]!.state).length
    // A page leaves by an edge, so the frame before it goes (and after it returns) is already cut. One that vanishes whole was lost.
    const cut = (frame: ScrollFrame) => frame.top <= 60 || frame.bottom >= covered
    const lost = frames.filter((frame, i) => i > 0 && (frame.state === 'none') !== (frames[i - 1]!.state === 'none') && !cut(frame.state === 'none' ? frames[i - 1]! : frame)).length
    const tenth = (value: number | undefined) => value === undefined ? null : Math.round(value * 10) / 10
    results[name] = { frames: frames.length, stale: frames.filter(frame => frame.state === 'stale').length, missing: frames.length - seen.length, lost, flips, moving: moving.length, off: drift.filter(value => value > 1).length, driftP90: tenth(drift[Math.floor(drift.length * 0.9)]), driftMax: tenth(drift.at(-1)), settled: frames.at(-1)!.state }
    writeFileSync(`${out}/${name}.json`, JSON.stringify(frames))
    console.log(name, JSON.stringify(results[name]))
    if (!report) {
      const r = results[name] as { stale: number; missing: number; lost: number; moving: number; off: number; driftP90: number | null }
      assert.equal(r.stale, 0, `${name}: no frame shows the page's old state`)
      // Faster scrolls take the row itself off screen, and a flick may do it between two frames.
      if (name === 'reading') assert.equal(r.missing, 0, `${name}: the page never disappears`)
      if (name === 'quick') assert.equal(r.lost, 0, `${name}: the page only leaves by an edge`)
      // A sampled capture may pair two neighbouring frames, so only the full recording can prove every frame.
      if (every) { assert.ok(r.moving > 0, `${name}: the chat moved`); assert.equal(r.off, 0, `${name}: the page is on its row in every frame`) }
      else assert.ok((r.driftP90 ?? 0) <= 4, `${name}: the page moves with its row`)
    }
    await Bun.sleep(400)
  }
} catch (error) { failed = true; console.log(error); console.log(f.diagnostics().slice(-1500)) } finally { if (process.env.KOKO_SCROLL_LOG) writeFileSync(`${out}/log.txt`, f.diagnostics()); worker.postMessage({ op: 'stop' }); await f.close(); worker.terminate(); client.close?.() }
process.exit(failed ? 1 : 0)
