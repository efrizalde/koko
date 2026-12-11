// A live inline visual stays on its row after Enter: seed a thread whose last turn ends with a visual and the
// reply after it, wait for the visual's document to go live, send a prompt with Enter, and once the new message,
// the running turn and the reply have all landed, prove the document's last placement still matches its slot's
// bounds (the placement log seam, `KOKO_WEBVIEW_PLACE_LOG`). A send relayouts the transcript under the page; a
// placement pipeline that misses that relayout leaves the page floating over the wrong rows.
//   VISUAL_SCRATCH=<...gpuix-scratch...> KOKOD=<kokod> bun scripts/visual-send-check.ts
// Needs the embedded web view (macOS, or Linux with the WPE companion in native/build); the stand-in Claude CLI
// (`perf/send/fake-claude.ts`) answers every turn, so no model is contacted.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DATA_DIR, SCRATCH, connect, startDaemon, stopPid } from '../visual/fixture.ts'
import { capture, launch, outputDir, step } from '../native/check-harness.ts'
import { BUNDLE_PAGE } from '../src/transcript/visual.pages.ts'
import { parsePlaceLog, placementOnSlot, type PlaceRect } from './visual-send-log.ts'

const out = outputDir('visual-send')
const until = async (check: () => Promise<boolean> | boolean, label: string, ms = 30000) => { const end = Date.now() + ms; for (;;) { try { if (await check()) return } catch {} if (Date.now() > end) throw Error(`Timed out: ${label}`); await Bun.sleep(50) } }

// ---- seed: a thread whose last turn ends with a visual and its reply ----
const state = await startDaemon(true)
process.on('exit', () => stopPid(state.daemonPid))
const client = await connect(state)
const fake = path.resolve(import.meta.dir, '../perf/send/fake-claude.ts')
chmodSync(fake, 0o755)
const settings = await client.call('settings.get', {})
await client.call('settings.update', { settings: { ...settings, providers: { ...settings.providers, 'claude-code': { binary: fake, env: { FAKE_CLAUDE_TURN_MS: '1200' } } } } })
const workspace = path.join(SCRATCH, 'workspace')
mkdirSync(workspace, { recursive: true })
const project = await client.call('projects.add', { path: workspace, name: 'visual-send' })
const provider = { kind: 'claude-code', instance: 'default' } as const
const idle = async (threadId: string) => until(async () => (await client.call('threads.get', { thread_id: threadId })).thread.status === 'idle', 'the thread goes idle', 60000)
const thread = await client.call('threads.create', { project_id: project.id, provider, pin_account: false, permission_mode: 'supervised', use_worktree: false, title: 'Visual send', message: { parts: [{ type: 'text', text: 'Show the bundle sizes.' }] } })
await idle(thread.id)
const published = await client.call('threads.visuals.publish', { thread_id: thread.id, title: 'Bundle size by route', height: 300, html: BUNDLE_PAGE })
await client.call('threads.send', { thread_id: thread.id, message: { parts: [{ type: 'text', text: 'And the summary?' }] } })
await idle(thread.id)
const doc = `visual:${thread.id}:${published.visual.id}`

// ---- the app, with the placement log on ----
const placeLog = path.join(SCRATCH, 'place.log')
writeFileSync(placeLog, '')
const clientDir = path.join(SCRATCH, 'client'), creds = path.join(SCRATCH, 'credentials')
mkdirSync(clientDir, { recursive: true })
const f = await launch(path.join(import.meta.dir, 'visual-send.fixture.ts'), {
  KOKO_OPAQUE: '1', KOKO_APPEARANCE: 'dark', KOKO_DATA_DIR: DATA_DIR, KOKO_CLIENT_CONFIG_DIR: clientDir, KOKO_GPUIX_CREDENTIALS_DIR: creds,
  KOKO_ENVIRONMENT_NAME: 'Development environment', KOKO_GPUIX_THREAD: thread.id, KOKO_WEBVIEW_PLACE_LOG: placeLog,
  KOKO_WINDOW_SIZE: process.env.KOKO_WINDOW_SIZE ?? '1280x1280',
})
const app = f.app
const entries = () => parsePlaceLog(existsSync(placeLog) ? readFileSync(placeLog, 'utf8') : '')
const slotBounds = async (): Promise<PlaceRect> => (await app.getByTestId('visual-frame').all())[0]!.bounds!
const onSlot = async () => placementOnSlot(entries(), doc, await slotBounds())
try {
  await app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
  await step('the visual goes live and its document sits on its slot', async () => {
    await until(async () => (await app.getByTestId('visual-live').count()) > 0, 'the visual is live', 30000)
    await until(onSlot, 'the document placement matches its slot', 30000)
    await capture(f, `${out}/1-live.png`)
  })
  await step('Enter sends, and after the reply the document still sits on its slot', async () => {
    const composer = app.getByTestId('composer')
    await composer.fill('One more thing, please.')
    await composer.press('enter')
    // The new message paints, the turn runs, the reply lands; each step relayouts the rows under the page.
    await until(async () => (await app.getByText('One more thing, please.').count()) > 0, 'the sent message paints')
    await idle(thread.id)
    // The reply row may sit below the fold of the virtual list; the painted text is the proof it landed.
    await until(async () => {
      const painted = await app.call('getPaintedText', {}).then((r: { text: string[] }) => r.text.join(' ')).catch(() => '')
      return painted.includes('Done: One more thing')
    }, 'the reply paints')
    await until(onSlot, 'the document placement matches its slot after the send', 30000)
    const slot = await slotBounds()
    assert.ok(slot.y + slot.height > 0 && slot.y < 1280, `the visual row is on screen (${JSON.stringify(slot)})`)
    await capture(f, `${out}/2-after-send.png`)
  })
  console.log('PASS visual-send: the live visual stayed on its row after Enter')
} catch (error) {
  console.log(f.diagnostics())
  console.log(`[visual-send] last placements: ${JSON.stringify(entries().filter(e => e.id === doc).slice(-6))}`)
  throw error
} finally { await f.close(); client.close?.() }
process.exit(0)
