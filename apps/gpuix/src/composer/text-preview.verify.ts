// Subtitle and transcript attachments preview as text (#331), in the real app against a scratch daemon.
//
// A sent message carries a `.srt`, a long `.jsonl`, and a misnamed binary `.srt`, all with the non-text media
// types platforms report. Their chips open a bounded read-only text preview: the subtitle reads, the
// transcript says it shows only the first part, the binary says it does not look like text. A dropped `.srt`
// can be edited as a private copy, a saved paste reopens under its chip, and cancelling leaves the last save intact.
// The workspace `subs.srt` opens in the
// file pane as text. `TEXT_PREVIEW_BEFORE=1` captures the same scenes on a build without the preview: the
// chips paint, and clicking one opens nothing.
//
//   KOKOD=<kokod binary> TEXT_PREVIEW_SCRATCH=<dir> KOKO_VERIFY_OUTPUT=<screenshot dir> bun src/composer/text-preview.verify.ts
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { Database } from 'bun:sqlite'
import { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { launchFixture } from '../requests/harness.ts'

const SCRATCH = process.env.TEXT_PREVIEW_SCRATCH ?? '/tmp/gpuix-scratch/text-preview'
const OUT = process.env.KOKO_VERIFY_OUTPUT ?? '/tmp/gpuix-scratch/text-preview-shots'
const KOKOD = process.env.KOKOD ?? path.resolve(import.meta.dir, '../../../../target/debug/kokod')
const ENTRY = path.resolve(import.meta.dir, '../main.tsx')
const BEFORE = process.env.TEXT_PREVIEW_BEFORE === '1'
const PORT = 4317
mkdirSync(OUT, { recursive: true })

const until = async (check: () => Promise<boolean> | boolean, label: string, ms = 30000) => {
  const end = Date.now() + ms
  for (;;) { try { if (await check()) return } catch { /* not yet */ } if (Date.now() > end) throw Error(`Timed out: ${label}`); await Bun.sleep(60) }
}

const SRT = `1
00:00:01,000 --> 00:00:03,500
The harbour lights come on one by one.

2
00:00:04,000 --> 00:00:06,250
<i>We leave on the morning tide.</i>

3
00:00:07,000 --> 00:00:09,000
Bring the charts, and the brass key.
`
const jsonlLine = (i: number) => JSON.stringify({ turn: i, speaker: i % 2 ? 'agent' : 'user', text: `Transcript line ${i}: the crew checks the manifest against the tide table.` })
const JSONL = Array.from({ length: 4000 }, (_, i) => jsonlLine(i + 1)).join('\n') + '\n'
const FAKE_SRT = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x08, 0x00, 0x66, 0x61, 0x6b, 0x65])

function startDaemon(): ChildProcess {
  const dir = path.join(SCRATCH, 'data')
  mkdirSync(dir, { recursive: true }); mkdirSync(path.join(SCRATCH, 'home'), { recursive: true })
  return spawn(KOKOD, ['--data-dir', dir, '--port', String(PORT)], {
    env: { HOME: path.join(SCRATCH, 'home'), PATH: process.env.PATH ?? '', KOKO_HEADLESS: '1' },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
}

async function run(theme: 'dark' | 'light') {
  rmSync(SCRATCH, { recursive: true, force: true }); mkdirSync(SCRATCH, { recursive: true })
  const repo = path.join(SCRATCH, 'repo')
  mkdirSync(repo, { recursive: true })
  writeFileSync(path.join(repo, 'subs.srt'), SRT)
  writeFileSync(path.join(repo, 'README.md'), '# Text preview fixture\n')
  execFileSync('git', ['init', '-q', repo])
  execFileSync('git', ['-C', repo, 'add', '.'])
  execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'Fixture'])

  const daemon = startDaemon()
  const closers: (() => Promise<void> | void)[] = [async () => {
    daemon.kill()
    await until(() => daemon.exitCode !== null || daemon.signalCode !== null, 'daemon exits')
  }]
  try {
    await until(() => existsSync(path.join(SCRATCH, 'data', 'daemon.token')), 'daemon token', 30000)
    const token = readFileSync(path.join(SCRATCH, 'data', 'daemon.token'), 'utf8').trim()
    const client = new KokoClient({ url: `ws://127.0.0.1:${PORT}/ws`, token })
    client.connect()
    await until(() => client.status === 'open', 'daemon connection', 30000)
    closers.push(() => client.close?.())

    const upload = async (name: string, mediaType: string, body: string | Buffer) => {
      const request = client.request('/assets')
      const response = await fetch(request.url, {
        method: 'POST',
        headers: { ...request.headers, 'content-type': mediaType, 'x-koko-filename': name },
        body: body as never,
      })
      assert.ok(response.ok, `upload ${name}: ${response.status}`)
      return (await response.json()) as { id: string; name: string; media_type: string; size: number }
    }
    // Reported the way platforms report them; the stored type is the daemon's business, the parts keep the
    // reported type so the client-side extension rule is what carries the preview.
    const srt = await upload('subs.srt', 'application/x-subrip', SRT)
    const jsonl = await upload('transcript.jsonl', 'application/x-ndjson', JSONL)
    const fake = await upload('fake.srt', 'application/x-subrip', FAKE_SRT)
    if (!BEFORE) {
      assert.equal(srt.media_type, 'text/plain; charset=utf-8', 'the daemon stores a subtitle as text')
      assert.equal(jsonl.media_type, 'text/plain; charset=utf-8', 'the daemon stores a transcript as text')
    }

    const project = await client.call('projects.add', { path: repo, name: 'Text preview fixture' })
    const thread = await client.call('threads.create', { project_id: project.id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', title: 'Subtitle review' })
    const paste = Array.from({ length: 36 }, (_, i) => SRT.replace(/^\d+$/gm, n => String(Number(n) + 3 * i))).join('\n')
    const pasted = await upload('pasted-text.txt', 'text/plain', paste)
    const draft = { text: 'Check the timing in @pasted1 ', attachments: [{ ...pasted, label: 'pasted1', path: 'data:text/plain;base64,' + Buffer.from(paste).toString('base64') }] }
    writeFileSync(path.join(SCRATCH, 'data', 'gpuix-ui.json'), JSON.stringify({ 'koko.composer.drafts': [[`main:thread:${thread.id}`, draft]] }))
    const turn = crypto.randomUUID()
    const messageId = crypto.randomUUID()
    const parts = [
      { type: 'text', text: 'Here are the subtitles and the transcript.' },
      { type: 'attachment', asset_id: srt.id, name: 'subs.srt', media_type: 'application/x-subrip', size: srt.size },
      { type: 'attachment', asset_id: jsonl.id, name: 'transcript.jsonl', media_type: 'application/x-ndjson', size: jsonl.size },
      { type: 'attachment', asset_id: fake.id, name: 'fake.srt', media_type: 'application/x-subrip', size: fake.size },
    ]
    const db = new Database(path.join(SCRATCH, 'data', 'state.sqlite'))
    db.exec('PRAGMA busy_timeout = 5000')
    const insert = db.prepare('INSERT INTO events(thread_id, turn_id, at, kind, payload) VALUES (?1, ?2, ?3, ?4, ?5)')
    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString()
    insert.run(thread.id, turn, ago(120), 'turn_started', JSON.stringify({ kind: 'turn_started', message_id: crypto.randomUUID(), message: { parts } }))
    insert.run(thread.id, turn, ago(110), 'assistant_message_completed', JSON.stringify({ kind: 'assistant_message_completed', message_id: messageId, origin: { kind: 'root' }, text: 'The workspace copy is [subs.srt](subs.srt). The third cue needs a timing pass.', thinking: null }))
    insert.run(thread.id, turn, ago(109), 'turn_completed', JSON.stringify({ kind: 'turn_completed', stop_reason: 'completed', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0 }, duration_ms: 1000, cost_usd: null, terminal_message_id: messageId }))
    const last = db.query('SELECT max(seq) AS s FROM events WHERE thread_id = ?1').get(thread.id) as { s: number }
    db.prepare('UPDATE threads SET last_seq = ?2, status = ?3 WHERE id = ?1').run(thread.id, last.s, 'idle')
    db.close()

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
    // Software rendering on a small VM can miss the capture window; evidence shots retry.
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
    await until(async () => (await painted()).includes('subs.srt'), 'sent chips paint', 40000)
    await Bun.sleep(600)
    await shot(`${BEFORE ? 'before' : 'after'}-sent-${theme}`)

    if (BEFORE) {
      // No preview exists yet: the chips are inert labels.
      const text = await painted()
      assert.ok(text.includes('transcript.jsonl') && text.includes('fake.srt'), 'all three attachments paint as chips')
      console.log(`PASS ${theme} (before): subtitle and transcript attachments paint as opaque chips`)
      return
    }

    const openPreview = async (assetId: string, label: string) => {
      await app.getByTestId(`attachment-text-chip-${assetId}`).click()
      await until(async () => (await app.getByTestId('attachment-text-preview').count()) > 0, label)
      await Bun.sleep(400)
    }
    const closePreview = async () => {
      await app.getByTestId('attachment-text-preview').press('escape')
      await until(async () => (await app.getByTestId('attachment-text-preview').count()) === 0, 'preview closes')
    }

    await app.getByTestId('square-pasted1').click()
    await until(async () => (await painted()).includes('morning tide'), 'pasted text opens')
    await app.clock.fastForward(500)
    let previous: Buffer | undefined
    await until(async () => {
      await painted()
      const current = readFileSync(path.join(SCRATCH, '.flush.png'))
      const settled = previous?.equals(current) ?? false
      previous = current
      return settled
    }, 'paste dialog settles')
    await shot(`after-paste-${theme}`)
    const pastedEditor = app.getByTestId('attachment-text-editor')
    await pastedEditor.fill('Edited paste')
    await app.getByTestId('attachment-text-save').click()
    await until(async () => (await app.getByTestId('attachment-text-preview').count()) === 0, 'saving closes the paste')
    await app.getByTestId('square-pasted1').click()
    await until(async () => (await painted()).includes('Edited paste'), 'saved text reopens on the same paste chip')
    await closePreview()

    await openPreview(srt.id, 'subtitle preview opens')
    await until(async () => (await painted()).includes('morning tide'), 'subtitle text loads', 20000)
    const srtText = await painted()
    assert.ok(srtText.includes('00:00:01,000') && srtText.includes('morning tide'), 'the subtitle text reads in the preview')
    assert.ok(!srtText.includes('Showing the first'), 'a small subtitle is not truncated')
    await shot(`after-preview-srt-${theme}`)
    await closePreview()

    await openPreview(jsonl.id, 'transcript preview opens')
    await until(async () => (await painted()).includes('Transcript line 1'), 'transcript text loads', 20000)
    const jsonlText = await painted()
    assert.ok(jsonlText.includes('Transcript line 1'), 'the transcript head reads in the preview')
    assert.ok(jsonlText.includes('Showing the first 256 KB of'), 'a long transcript says it shows only the first part')
    await shot(`after-preview-jsonl-${theme}`)
    await closePreview()

    await openPreview(fake.id, 'binary preview opens')
    await until(async () => (await painted()).includes("doesn't look like text"), 'binary degradation loads', 20000)
    assert.ok((await painted()).includes("doesn't look like text"), 'a misnamed binary degrades to a named problem')
    await shot(`after-preview-binary-${theme}`)
    await closePreview()

    // The composer tray: a dropped subtitle previews from its card, and its × removes without opening.
    const dropFile = path.join(SCRATCH, 'dropped.srt')
    writeFileSync(dropFile, SRT)
    const zone = await app.getByTestId('composer-drop-zone').center()
    await app.mouse.move(zone); await Bun.sleep(200)
    await app.call('fileDrop' as never, { ...zone, paths: [dropFile] } as never)
    await until(async () => (await app.getByTestId('attachment-file1').count()) > 0, 'the dropped subtitle lands in the tray', 40000).catch(async (error) => {
      await app.screenshot({ path: `${OUT}/debug-tray-${theme}.png` }).catch(() => {})
      console.log('painted at tray failure:', (await painted().catch(() => '')).slice(0, 800))
      throw error
    })
    await Bun.sleep(600)
    await shot(`after-tray-${theme}`)
    const card = await app.getByTestId('attachment-file1').bounds()
    await app.mouse.click({ x: card.x + 30, y: card.y + card.height / 2 })
    await until(async () => (await app.getByTestId('attachment-text-preview').count()) > 0, 'tray card opens the preview')
    await until(async () => (await painted()).includes('morning tide'), 'tray preview text loads', 20000)
    assert.ok((await painted()).includes('morning tide'), 'the tray preview reads the dropped subtitle')
    await shot(`after-tray-preview-${theme}`)
    await app.getByTestId('attachment-text-edit').click()
    const editor = app.getByTestId('attachment-text-editor')
    await editor.waitFor()
    await editor.fill('A revised subtitle.')
    await app.getByTestId('attachment-text-save').click()
    await until(async () => (await app.getByTestId('attachment-text-preview').count()) === 0, 'saving closes the draft copy')
    assert.equal(readFileSync(dropFile, 'utf8'), SRT, 'editing a draft leaves the source file untouched')
    await app.getByTestId('attachment-file1').click()
    await editor.waitFor()
    await until(async () => (await painted()).includes('A revised subtitle.'), 'saved text reopens on the same chip')
    await editor.fill('Discard this.')
    await app.getByTestId('attachment-text-cancel').click()
    await until(async () => (await app.getByTestId('attachment-text-preview').count()) === 0, 'cancelling closes the draft copy')
    await app.getByTestId('attachment-file1').click()
    await editor.waitFor()
    await until(async () => (await painted()).includes('A revised subtitle.'), 'cancel keeps the saved copy')
    await closePreview()
    await app.mouse.click(await app.getByTestId('remove-attachment-file1').center())
    await until(async () => (await app.getByTestId('attachment-file1').count()) === 0, 'the × removes the card')
    await Bun.sleep(300)
    assert.equal(await app.getByTestId('attachment-text-preview').count(), 0, 'the × opens no preview')

    // The file pane: the workspace subtitle opens as text.
    await app.getByTestId('environment-toggle').click()
    await app.getByTestId('environment-editor').waitFor({ timeoutMs: 20000 })
    if (await app.getByTestId('environment-editor-picker').count()) {
      await app.getByTestId('environment-editor-picker').click()
      await app.getByTestId('environment-editor-explorer').waitFor()
      await app.getByTestId('environment-editor-explorer').click()
    } else await app.getByTestId('environment-editor').click()
    await until(async () => (await app.getByTestId('right-dock').count()) > 0, 'dock opens')
    await app.getByTestId('dock-file-subs.srt').waitFor({ timeoutMs: 20000 })
    await app.getByTestId('dock-file-subs.srt').click()
    await until(async () => (await painted()).includes('00:00:07,000'), 'the file pane shows the subtitle text', 40000)
    await app.getByTestId('environment-toggle').click()
    await Bun.sleep(500)
    await shot(`after-filepane-${theme}`)
    await openPreview(srt.id, 'sent subtitle reopens')
    await app.getByTestId('attachment-text-edit').waitFor()
    await app.getByTestId('attachment-text-edit').click()
    await until(async () => (await app.getByTestId('attachment-text-preview').count()) === 0, 'edit as draft closes the preview')
    await until(async () => (await painted()).includes('morning tide') && (await painted()).includes('Check the timing'), 'edit as draft keeps the existing prompt')
    console.log(`PASS ${theme}: text previews, pasted text edits, draft copies, cancel and edit as draft`)
  } finally {
    for (const close of closers.reverse()) await close()
  }
}

for (const theme of ['dark', 'light'] as const) await run(theme)
process.exit(0)
