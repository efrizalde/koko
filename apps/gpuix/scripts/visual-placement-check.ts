// Where a visual that waits for the reader sits (`Turn.tsx`): a real Claude turn runs four tool calls, then publishes the
// layout picker with `await_answer` and waits. With no scroll, the card must be in view under the live work and above the
// composer; a tile picked in the page drafts the answer; once sent and the turn settles, the card is the same element
// (never remounted), now under the "Worked for" fold and above the reply. Its own scratch daemon (this checkout's
// `KOKOD`); never ~/.koko.
//   VISUAL_SCRATCH=<dir containing gpuix-scratch> KOKOD=<checkout>/target/debug/kokod bun scripts/visual-placement-check.ts [dark|light]
// The page's draft needs the embedded web view (Linux: native/build/libkoko-webview.so and native/build/wpe; macOS:
// the web view library); without one the check stops after the waiting placement.
import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { DATA_DIR, SCRATCH, connect, startDaemon, stopPid } from '../visual/fixture.ts'
import { capture, launch, outputDir } from '../native/check-harness.ts'
import { LAYOUT_PAGE, LAYOUT_SCHEMA } from '../src/transcript/visual.pages.ts'

const variant = (process.argv[2] ?? 'dark') as 'dark' | 'light'
const out = outputDir('visual-placement')
const until = async (check: () => Promise<boolean> | boolean, label: string, ms = 20000) => { const end = Date.now() + ms; for (;;) { try { if (await check()) return } catch {} if (Date.now() > end) throw Error(`Timed out: ${label}`); await Bun.sleep(50) } }

const BROWSER = '154.0.8037.92'
const installed = path.join(homedir(), '.koko/cache/html-preview', BROWSER), linked = path.join(DATA_DIR, 'cache/html-preview', BROWSER)
const state = await startDaemon(true)
process.on('exit', () => stopPid(state.daemonPid))
if (existsSync(installed) && !existsSync(linked)) { mkdirSync(path.dirname(linked), { recursive: true }); symlinkSync(installed, linked) }
const client = await connect(state)
const workspace = path.join(SCRATCH, 'workspace')
mkdirSync(workspace, { recursive: true })
writeFileSync(path.join(workspace, 'args.json'), JSON.stringify({ html: LAYOUT_PAGE, title: 'Pick a layout', height: 420, await_answer: true, answer_schema: LAYOUT_SCHEMA, timeout_seconds: 900 }, null, 1))
const project = await client.call('projects.add', { path: workspace, name: 'visual-placement' })
const prompt = [
  'Run these four shell commands as four separate Bash tool calls, one after another: `ls`, `pwd`, `date`, `echo ready`.',
  'Then read args.json in this folder and call the koko_html_publish tool once (load it with ToolSearch first if it is deferred) with exactly those arguments: html, title, height, await_answer, answer_schema and timeout_seconds, copied verbatim.',
  'The call waits for me. When it returns, reply with one short sentence that says its status and, if answered, the layout.',
].join(' ')
const thread = await client.call('threads.create', { project_id: project.id, provider: { kind: 'claude-code', instance: 'default' }, model: 'haiku', permission_mode: 'full-access', title: `Visual placement ${variant}`, message: { parts: [{ type: 'text', text: prompt }] } })

const f = await launch(path.join(import.meta.dir, '../src/main.tsx'), {
  KOKO_OPAQUE: '1', KOKO_APPEARANCE: variant, KOKO_DATA_DIR: DATA_DIR, KOKO_URL: '', KOKO_CLIENT_CONFIG_DIR: path.join(SCRATCH, 'client'),
  KOKO_GPUIX_CREDENTIALS_DIR: path.join(SCRATCH, 'credentials'), KOKO_ENVIRONMENT_NAME: 'Development environment', KOKO_GPUIX_THREAD: thread.id,
  KOKO_WINDOW_SIZE: process.env.KOKO_WINDOW_SIZE ?? '1280x820',
})
const app = f.app
type Node = { id?: unknown; bounds?: { x: number; y: number; width: number; height: number } }
const first = async (testId: string) => ((await app.getByTestId(testId).all()) as Node[])[0]
const box = async (testId: string) => { const b = (await first(testId))?.bounds; if (!b) throw Error(`No bounds for ${testId}`); return b }
const bottom = (b: { y: number; height: number }) => b.y + b.height
const shot = (name: string) => capture(f, `${out}/${name}-${variant}.png`, { webViews: true })
try {
  await app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
  await until(async () => (await app.getByTestId('visual-answer-bar').count()) > 0, 'the answer bar (four tool calls, then the visual waits)', 300_000)
  await until(async () => (await app.getByTestId('visual-picture').count()) + (await app.getByTestId('visual-live').count()) > 0, 'the page or its picture')
  await Bun.sleep(1200)

  // 1. Waiting: below the live work, its answer bar above the composer, with no scroll.
  const work = await box('live-work'), figure = await box('visual-figure'), bar = await box('visual-answer-bar')
  const transcript = await box('transcript')
  const composerTop = (await first('composer-overlay'))?.bounds?.y ?? (await box('composer')).y
  console.log(JSON.stringify({ work, figure, bar, transcript, composerTop }))
  assert.ok(bottom(work) <= figure.y + 1, `the card sits under the live work (work ends ${bottom(work)}, card starts ${figure.y})`)
  assert.ok(bar.y >= transcript.y && bottom(bar) <= composerTop + 1, `the answer bar is in view above the composer (bar ${bar.y}–${bottom(bar)}, composer ${composerTop})`)
  const mounted = (await first('visual-figure'))?.id
  console.log('figure node', JSON.stringify(await first('visual-figure')))
  await shot('1-waiting')

  const embedded = process.platform === 'darwin' || (existsSync(path.join(import.meta.dir, '../native/build/libkoko-webview.so')) && existsSync(path.join(import.meta.dir, '../native/build/wpe')))
  if (!embedded) { console.log('PASS waiting placement (no embedded web view: the draft and settle steps need one)'); process.exit(0) }

  // 2. A tile picked in the page drafts the answer (the page's own state).
  await until(async () => (await app.getByTestId('visual-live').count()) > 0, 'the page is live without a press', 30_000)
  await Bun.sleep(1500)
  const live = await box('visual-figure')
  await app.mouse.click({ x: live.x + live.width * 0.5, y: live.y + 70 })
  await until(async () => (await app.getByText('Layout B · Side panel').count()) > 0, 'the draft reaches the answer bar', 15_000)
  await shot('2-drafted')

  // 3. Send; while the agent replies and the turn settles, the figure stays the same element.
  await app.getByTestId('visual-answer-send').click()
  await until(async () => (await app.getByTestId('visual-answer-receipt').count()) > 0, 'the receipt', 20_000)
  const db = new Database(path.join(DATA_DIR, 'state.sqlite'), { readonly: true })
  const turnId = (db.query('SELECT turn_id FROM events WHERE thread_id = ?1 AND kind = ?2 LIMIT 1').get(thread.id, 'turn_started') as { turn_id: string }).turn_id
  db.close()
  let remounted = false
  await until(async () => {
    const id = (await first('visual-figure'))?.id
    if (mounted !== undefined && id !== undefined && id !== mounted) remounted = true
    return (await app.getByTestId(`worked-${turnId}`).count()) > 0 && (await app.getByTestId('answer-copy').count()) > 0
  }, 'the turn settles with a reply', 180_000)
  await Bun.sleep(1500)
  assert.ok(!remounted && (mounted === undefined || (await first('visual-figure'))?.id === mounted), 'the card is never remounted')

  // 4. Settled: user message, "Worked for", the card, then the reply.
  const fold = await box(`worked-${turnId}`), settled = await box('visual-figure'), reply = await box('answer-copy')
  console.log(JSON.stringify({ fold, settled, reply }))
  assert.ok(bottom(fold) <= settled.y + 1, 'the card is under the "Worked for" fold')
  assert.ok(bottom(settled) <= reply.y + 1, 'the card is above the reply')
  assert.equal(await app.getByTestId('visual-answer-receipt').count(), 1, 'the receipt stays')
  await shot('3-settled')
  console.log(`PASS ${variant}: waiting card in view under the live work, drafted in place, same element after settling under the fold and above the reply`)
} catch (error) { console.log(f.diagnostics()); await shot('failure').catch(() => {}); throw error } finally { await f.close(); client.close?.() }
process.exit(0)
