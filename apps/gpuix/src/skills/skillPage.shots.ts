// Evidence captures of a skill's page: `SHOT_OUT=<dir> SHOT_THEMES=dark,light bun src/skills/skillPage.shots.ts [mode…]`.
// Writes `<out>/skill-page-<mode>-<theme>.png`.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

const out = process.env.SHOT_OUT ?? path.join(tmpdir(), 'gpuix-skill-page-shots')
const themes = (process.env.SHOT_THEMES ?? 'dark,light').split(',')
const ALL = ['wide', 'wide-script', 'narrow', 'sheet', 'missing', 'update']
const modes = process.argv.slice(2).length ? process.argv.slice(2) : ALL
mkdirSync(out, { recursive: true })
for (const theme of themes) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-skill-page-'))
  const fixture = await launchFixture(path.join(import.meta.dir, 'skillPage.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KOKO_APPEARANCE: theme, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch,
    KOKO_URL: '', KOKO_TOKEN: '', KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_OPAQUE: '1',
  })
  const app = fixture.app
  const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms))
  const click = async (id: string) => {
    const target = app.getByTestId(id)
    await target.waitFor({ timeoutMs: 15000 })
    await settle(200)
    const deadline = Date.now() + 10000
    while (true) { try { await target.click(); return } catch (e) { if (Date.now() > deadline) throw e; await settle(30) } }
  }
  try {
    await app.getByTestId('fixture-ready').waitFor({ timeoutMs: 60000 })
    for (const mode of modes) { try {
      const base = mode === 'wide-script' ? 'wide' : mode
      await click(`fixture-${base === 'wide' ? 'narrow' : 'wide'}`)
      await click(`fixture-${base}`)
      if (base === 'missing' || base === 'update') await app.getByTestId('skill-page-empty').waitFor({ timeoutMs: 15000 })
      else await app.getByTestId('skill-page-file-bar').waitFor({ timeoutMs: 15000 })
      if (mode === 'wide-script') await click('skill-page-file-scripts/audit.sh')
      await settle(900)
      await app.screenshot({ path: `${out}/skill-page-${mode}-${theme}.png` })
      console.log('shot', mode, theme)
    } catch (e) { console.log('FAILED', mode, String(e).slice(0, 200)); await app.screenshot({ path: `${out}/failed-${mode}-${theme}.png` }) } }
  } finally { await fixture.close(); rmSync(scratch, { recursive: true, force: true }) }
}
