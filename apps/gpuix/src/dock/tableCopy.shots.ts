// Evidence captures of table cell selection and copy (#191):
// `SHOT_THEMES=dark,light bun src/dock/tableCopy.shots.ts`. Writes
// `<out>/<mode>-<theme>.png` for the selected rectangle and the failed copy.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

const out = process.env.SHOT_OUT ?? '/tmp/table-copy-shots'
const themes = (process.env.SHOT_THEMES ?? 'dark,light').split(',')
mkdirSync(out, { recursive: true })
for (const theme of themes) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-table-copy-shots-'))
  const fixture = await launchFixture(path.join(import.meta.dir, 'tableCopy.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KOKO_APPEARANCE: theme, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch,
    KOKO_URL: '', KOKO_TOKEN: '', KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_OPAQUE: '1', KOKO_HEADLESS: '1',
  })
  const app = fixture.app
  const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms + 300))
  const click = async (id: string) => {
    const target = app.getByTestId(id)
    await target.waitFor({ timeoutMs: 15000 })
    await settle(200)
    const deadline = Date.now() + 20000
    while (true) { try { await target.click(); break } catch (e) { if (Date.now() > deadline) throw e; await settle(200) } }
    await settle(200)
  }
  try {
    await app.getByTestId('fixture-ready').waitFor({ timeoutMs: 60000 })
    await click('file-table-cell-0-0')
    await app.getByTestId('file-table-grid').press('shift-down')
    await app.getByTestId('file-table-grid').press('shift-right')
    await settle(500)
    await app.screenshot({ path: `${out}/selected-${theme}.png` })
    console.log('shot', 'selected', theme)
    await click('fixture-failed')
    await click('file-table-cell-1-1')
    await app.getByTestId('file-table-grid').press('ctrl-c')
    await app.getByTestId('file-table-copy-problem').waitFor({ timeoutMs: 15000 })
    await settle(500)
    await app.screenshot({ path: `${out}/failed-${theme}.png` })
    console.log('shot', 'failed', theme)
  } finally { await fixture.close(); rmSync(scratch, { recursive: true, force: true }) }
}
