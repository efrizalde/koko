// Drives preview recording on the fixture's stand-in page host and captures
// each state: `bun src/preview/record.shots.ts` (PNGs go to
// KOKO_VERIFY_OUTPUT, else native/build/record). Needs the patched addon
// and a screen; every launch uses a scratch directory.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'
import { acquirePreviewUiLock } from '../../scripts/preview-ui-lock.ts'

const out = path.resolve(process.env.KOKO_VERIFY_OUTPUT ?? 'native/build/record')
mkdirSync(out, { recursive: true })
const release = acquirePreviewUiLock()
const themes = (process.env.RECORD_THEMES ?? 'dark,light').split(',').filter(Boolean)

async function run(theme: string) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-scratch-record-'))
  const recordings = path.join(scratch, 'recordings')
  const f = await launchFixture(path.join(import.meta.dir, 'record.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KOKO_NO_ACTIVATE: '1', KOKO_APPEARANCE: theme, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch,
    KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_URL: '', KOKO_TOKEN: '', KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_WINDOW_SIZE: '1280x820',
    KOKO_RECORDINGS_DIR: recordings,
  })
  const shot = async (name: string) => { await Bun.sleep(600); await f.app.screenshot({ path: path.join(out, `${name}-${theme}.png`) }); console.log(`shot ${name}-${theme}`) }
  try {
    const a = f.app
    await a.getByTestId('record-ready').waitFor({ timeoutMs: 60_000 })
    await a.getByTestId('preview-record').waitFor({ timeoutMs: 20_000 })
    await shot('idle')
    // Settings live in the More menu.
    await a.getByTestId('preview-more').click()
    await a.getByTestId('preview-record-fps-15').waitFor({ timeoutMs: 10_000 })
    await shot('menu')
    await a.getByTestId('preview-record-fps-15').press('escape')
    await Bun.sleep(300)
    // Record, click the demo page, stop: the strip ends attached with a poster.
    await a.getByTestId('preview-record').click()
    await a.getByTestId('preview-record-strip').waitFor({ timeoutMs: 10_000 })
    await Bun.sleep(1200)
    await a.getByTestId('record-fake-signin').click()
    await Bun.sleep(900)
    await shot('recording')
    await a.getByTestId('preview-record-stop-strip').click()
    await a.getByTestId('preview-record-poster').waitFor({ timeoutMs: 30_000 })
    assert.match(await a.getByTestId('preview-record-strip').textContent(), /Recording attached|Recording ready/)
    await shot('ready')
    console.log(`PASS record ${theme}`)
  } catch (error) {
    await f.app.screenshot({ path: path.join(out, `failed-${theme}.png`) }).catch(() => {})
    console.error(f.diagnostics())
    throw error
  } finally { await f.close(); rmSync(scratch, { recursive: true, force: true }) }
}

try {
  for (const theme of themes) await run(theme)
} finally { release() }
