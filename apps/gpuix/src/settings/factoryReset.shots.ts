// Evidence captures of Settings › Storage › Reset Koko: `bun src/settings/factoryReset.shots.ts`. Walks the two steps and writes
// `<SHOT_OUT>/<step>-<light|dark>.png`. The fixture's reset is a stand-in: nothing is stopped or erased.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

const out = process.env.SHOT_OUT ?? path.resolve('factory-reset-shots')
mkdirSync(out, { recursive: true })
const settle = () => new Promise((r) => setTimeout(r, 900))
for (const appearance of (process.env.SHOT_APPEARANCES ?? 'light,dark').split(',')) for (const mode of ['ok', 'fail']) {
  const scratch = mkdtempSync(path.join(out, 'gpuix-reset-'))
  const fixture = await launchFixture(path.join(import.meta.dir, 'factoryReset.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KOKO_APPEARANCE: appearance, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch,
    KOKO_URL: '', KOKO_TOKEN: '', KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_OPAQUE: '1', KOKO_NO_ACTIVATE: '1', RESET_FIXTURE: mode,
  })
  const { app } = fixture
  const shot = async (name: string) => { await settle(); await app.screenshot({ path: path.join(out, `${name}-${appearance}.png`) }); console.log('shot', name, appearance) }
  try {
    await app.getByTestId('fixture-ready').waitFor({ timeoutMs: 60000 })
    if (mode === 'ok') await shot('1-idle')
    await app.getByTestId('factory-reset').click()
    await app.getByTestId('factory-reset-confirm').waitFor({ timeoutMs: 5000 })
    if (mode === 'ok') await shot('2-confirm')
    await app.getByTestId('factory-reset-yes').click()
    await app.getByTestId('factory-reset-input').waitFor({ timeoutMs: 5000 })
    if (mode === 'ok') await shot('3-type')
    await app.getByTestId('factory-reset-input').fill('reset')
    if (mode === 'ok') await shot('4-ready')
    await app.getByTestId('factory-reset-submit').click()
    await app.getByTestId('factory-reset-running').waitFor({ timeoutMs: 5000 })
    if (mode === 'ok') await shot('5-running')
    else { await app.getByTestId('factory-reset-error').waitFor({ timeoutMs: 8000 }); await shot('6-failed') }
  } finally { await fixture.close(); rmSync(scratch, { recursive: true, force: true }) }
}
