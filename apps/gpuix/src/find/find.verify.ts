// Find in thread (#297) in the real app, against a scratch daemon seeded by `find.seed.ts` ("Find QA": 160 turns, the
// matches planted in old history, deep in a large tool result, in folded reasoning and in a folded code block; its
// header says how to start the daemon with the stand-in CLI `fake-stream-claude.ts`).
//
//   FIND_DATA_DIR=<…gpuix-scratch…/data> bun src/find/find.verify.ts      (KOKO_VERIFY_OUTPUT for the screenshots,
//   FIND_THEMES=dark to run one theme, FIND_LIVE=0 to skip typing during a streamed turn)
//
// For each theme: ⌘F (Ctrl+F off macOS) opens the bar, typing finds, Enter walks every match; each one must be painted as
// the active highlight with its real text (never a stub or "Loading the saved result."), and the walk pages in history
// the first page never loaded. Escape closes and the reader is back at the tail. Prints the jump times.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

const data = process.env.FIND_DATA_DIR ?? ''
if (!data.includes('gpuix-scratch')) throw Error('Set FIND_DATA_DIR to a scratch daemon seeded by find.seed.ts')
const out = process.env.KOKO_VERIFY_OUTPUT ?? path.join(path.dirname(data), 'evidence')
mkdirSync(out, { recursive: true })
const root = path.resolve(import.meta.dir, '../..')
const primary = process.platform === 'darwin' ? 'cmd' : 'ctrl'
/** The window reopens its last thread from this file; each launch opens the one it names (`KOKO_GPUIX_THREAD`). */
const forgetView = () => rmSync(path.join(data, 'gpuix-ui.json'), { force: true })

const port = Number(readFileSync(path.join(data, 'daemon.port'), 'utf8')), token = readFileSync(path.join(data, 'daemon.token'), 'utf8').trim()
async function rpc(method: string, params: unknown): Promise<any> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Authorization: `Bearer ${token}` } } as never)
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no })
  return await new Promise((ok, no) => { ws.onmessage = (m) => { const r = JSON.parse(String(m.data)); if (r.id !== 1) return; ws.close(); r.error ? no(Error(r.error.message)) : ok(r.result) }; ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })) })
}
const { threads } = await rpc('threads.list', {})
const qa = threads.find((t: { title: string }) => t.title === 'Find QA')
assert.ok(qa, 'seeded "Find QA" thread')
const expected = (await rpc('threads.find', { thread_id: qa.id, query: 'quasar' })).hits as { part: string; snippet: string }[]
assert.equal(expected.length, 6, 'six planted matches')

type Probe = { generation: number; pages: number; pagingMs: number; settledMs: number; attempts: number; reason: number; washes: number; active: { text: string; start: number; end: number } | null }
for (const theme of (process.env.FIND_THEMES ?? 'dark,light').split(',').filter((name) => name === 'dark' || name === 'light')) {
  const scratch = path.join(path.dirname(data), `client-${theme}`)
  forgetView()
  // The app prints what it painted after each jump settles (`KOKO_FIND_PROBE`).
  const probes: Probe[] = []
  let partial = ''
  const f = await launchFixture(path.join(root, 'src/main.tsx'), {
    KOKO_FIND_PROBE: '1',
    KOKO_DATA_DIR: data, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: path.join(scratch, 'credentials'), KOKO_URL: '', KOKO_TOKEN: '',
    KOKO_APPEARANCE: theme, KOKO_OPAQUE: '1', KOKO_NO_ACTIVATE: '1', KOKO_GPUIX_THREAD: qa.id, KOKO_ENVIRONMENT_NAME: 'Development environment',
  }, { stderr: (chunk) => {
    const lines = (partial + chunk).split('\n'); partial = lines.pop() ?? ''
    for (const line of lines) { const at = line.indexOf('[find-probe] '); if (at >= 0) probes.push(JSON.parse(line.slice(at + 13))) }
  } })
  const app = f.app
  const painted = async () => String((await app.call('getPaintedText' as never, {} as never) as { text: string[] }).text)
  const active = async () => probes.at(-1)?.active ?? null
  const press = (keys: string) => app.call('keystrokes' as never, { keys } as never)
  const until = async (check: () => Promise<boolean>, label: string, ms = 15000) => {
    const end = Date.now() + ms
    for (;;) { try { if (await check()) return } catch {} if (Date.now() > end) { await app.screenshot({ path: `${out}/failed-${theme}.png` }).catch(() => {}); throw Error(`Timed out: ${label}`) } await Bun.sleep(30) }
  }
  try {
    await app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
    await until(async () => (await painted()).includes('Step 159 is done'), 'the thread at its tail')
    assert.ok(!(await painted()).includes('The quasar module is fixed'), 'old history is not loaded yet')
    await press(`${primary}-f`)
    await until(async () => (await app.getByTestId('thread-find-bar').count()) > 0, 'the bar opens on ⌘F')
    await press('q u a s a r')
    // The first jump goes to the match nearest the reader (the tail): the last one.
    await until(async () => (await painted()).includes('6 of 6'), '"6 of 6"')
    await until(async () => !!(await active())?.text.toLowerCase().includes('quasar'), 'the newest match is the active highlight')
    await app.screenshot({ path: `${out}/1-newest-${theme}.png` })
    // Enter walks forward from the oldest: a folded code block in unloaded history, an old answer, a prompt, line 300 of a
    // large result inside folded work, folded reasoning.
    const walk = [
      ['1 of 6', 'quasar_gate', 'code'], ['2 of 6', 'The quasar module is fixed', 'answer'], ['3 of 6', 'quasar flag', 'prompt'],
      ['4 of 6', 'quasar overflow at frame 300', 'tool-output'], ['5 of 6', 'quasar drift', 'reasoning'],
    ] as const
    for (const [count, text, name] of walk) {
      const started = performance.now(), before = probes.length
      await press('enter')
      await until(async () => (await painted()).includes(count), count)
      await until(async () => { const h = probes.length > before ? await active() : null; return !!h && h.text.includes(text) && h.text.slice(h.start, h.end).toLowerCase() === 'quasar' }, `${name}: the active highlight on its real text`)
      const p = probes.at(-1)!
      console.log(`${theme} ${count} ${name}: ${p.pages} older pages in ${p.pagingMs} ms, placed ${p.settledMs} ms after the jump (${p.attempts} scrolls, end ${p.reason}); probe seen ${(performance.now() - started).toFixed(0)} ms after Enter`)
      assert.ok(!(await painted()).includes('Loading the saved result.'), 'no stub is shown as found')
      await app.screenshot({ path: `${out}/2-${count.split(' ')[0]}-${name}-${theme}.png` })
    }
    // Escape closes; the reader is back where they were (the tail), with the match washes gone.
    await press('escape')
    await until(async () => (await app.getByTestId('thread-find-bar').count()) === 0, 'Escape closes the bar')
    await until(async () => (await painted()).includes('Step 159 is done'), 'back at the tail after closing')
    await app.screenshot({ path: `${out}/3-closed-${theme}.png` })
    console.log(`PASS ${theme}: find reached all six matches, then returned to the tail`)
  } finally { await f.close() }
}
// Typing in the bar while an agent streams (the seed's stand-in CLI posts a message or a tool call every 250 ms): each
// keystroke must reach the field promptly and the transcript must keep streaming.
if (process.env.FIND_LIVE !== '0') {
  const live = await rpc('threads.create', { project_id: qa.project_id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', title: 'Find live' })
  await rpc('threads.send', { thread_id: live.id, message: { parts: [{ type: 'text', text: 'Run the quasar checks' }] } })
  const scratch = path.join(path.dirname(data), 'client-live')
  forgetView()
  const f = await launchFixture(path.join(root, 'src/main.tsx'), {
    KOKO_DATA_DIR: data, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: path.join(scratch, 'credentials'), KOKO_URL: '', KOKO_TOKEN: '',
    KOKO_APPEARANCE: 'dark', KOKO_OPAQUE: '1', KOKO_NO_ACTIVATE: '1', KOKO_GPUIX_THREAD: live.id, KOKO_ENVIRONMENT_NAME: 'Development environment',
  })
  const app = f.app
  const painted = async () => String((await app.call('getPaintedText' as never, {} as never) as { text: string[] }).text)
  // What the live turn shows, without the bar (so typing alone never counts as the transcript moving).
  const transcript = async () => (await painted()).replace(/progress|\d+ of \d+|No results/g, '')
  try {
    await app.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
    for (let i = 0; i < 400 && !(await painted()).includes('Run the quasar checks'); i++) await Bun.sleep(50)
    await Bun.sleep(1500)
    const before = await transcript()
    // Keystroke → the typed text painted, through the automation round trip (so compare the two, not the absolute value).
    const typing = async (word: string) => {
      const echoes: number[] = []
      for (let i = 0; i < word.length; i++) {
        const started = performance.now()
        await app.call('keystrokes' as never, { keys: word[i]! } as never)
        for (let k = 0; k < 200 && !(await painted()).includes(word.slice(0, i + 1)); k++) await Bun.sleep(5)
        echoes.push(performance.now() - started)
      }
      const sorted = echoes.sort((a, b) => a - b)
      return `p50 ${sorted[Math.floor(sorted.length / 2)]!.toFixed(0)} ms, max ${sorted.at(-1)!.toFixed(0)} ms`
    }
    // The baseline: the composer, during the same stream.
    await app.getByTestId('composer').click()
    const composer = await typing('steadyx')
    await app.call('keystrokes' as never, { keys: `${primary}-a backspace` } as never)
    await app.call('keystrokes' as never, { keys: `${primary}-f` } as never)
    await app.getByTestId('thread-find-field').waitFor({ timeoutMs: 10_000 })
    const find = await typing('progress')
    for (let i = 0; i < 400 && !/\d+ of \d+/.test(await painted()); i++) await Bun.sleep(25)
    assert.match(await painted(), /\d+ of \d+/, 'the count shows while the agent streams')
    await Bun.sleep(1500)
    const after = await transcript()
    assert.notEqual(after, before, 'the transcript kept streaming while typing')
    await app.screenshot({ path: `${out}/4-live-dark.png` })
    console.log(`live: keystroke → painted, while the agent streams: find field ${find}; composer ${composer} (both include the automation round trip)`)
    await app.call('keystrokes' as never, { keys: 'escape' } as never)
    console.log('PASS live: typing stayed responsive while the agent streamed')
  } finally { await f.close() }
}
process.exit(0)
