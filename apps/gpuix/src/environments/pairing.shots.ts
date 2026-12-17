// Drives "Pair a device" on the pairing fixture and captures each state:
// `bun src/environments/pairing.shots.ts` (PNGs go to KOKO_VERIFY_OUTPUT, else native/build/pairing). Needs a screen;
// every launch uses a scratch directory.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

const out = path.resolve(process.env.KOKO_VERIFY_OUTPUT ?? 'native/build/pairing')
mkdirSync(out, { recursive: true })
const themes = (process.env.PAIRING_THEMES ?? 'dark,light').split(',').filter(Boolean)

for (const theme of themes) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-pairing-'))
  const f = await launchFixture(path.join(import.meta.dir, 'pairing.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KOKO_NO_ACTIVATE: '1', KOKO_APPEARANCE: theme, KOKO_REDUCED_MOTION: process.env.PAIRING_FRAMES ? '0' : '1', KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch,
    KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_URL: '', KOKO_TOKEN: '', KOKO_ENVIRONMENT_NAME: 'Studio', KOKO_WINDOW_SIZE: '1280x900',
  })
  const a = f.app
  const click = async (id: string) => { await a.getByTestId(id).waitFor({ timeoutMs: 20_000 }); await a.getByTestId(id).click(); await Bun.sleep(250) }
  const shot = async (name: string) => { await a.mouse.move({ x: 1270, y: 890 }); await Bun.sleep(600); await a.screenshot({ path: path.join(out, `${name}-${theme}.png`) }); console.log(`shot ${name}-${theme}`) }
  try {
    await a.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
    await click('rail-settings')
    await click('settings-tab-devices')
    await click('paired-devices-open')
    await a.getByTestId('pairing-create').waitFor({ timeoutMs: 15_000 })
    await a.getByTestId('environment-tailscale').waitFor({ timeoutMs: 15_000 })
    await shot('pair-setup')
    await click('paired-devices-revoked')
    await a.getByTestId('restore-old').waitFor({ timeoutMs: 15_000 })
    await shot('pair-revoked')
    await click('paired-devices-revoked')
    await a.getByText('Operator').click()
    await a.getByTestId('pairing-allow-elevated').waitFor()
    await shot('pair-elevated')
    await click('pairing-allow-elevated')
    await click('pairing-create')
    await a.getByTestId('pairing-qr').waitFor({ timeoutMs: 15_000 })
    assert.match(await a.getByTestId('pairing-code').textContent(), /482913/)
    await shot('pair-invitation')
    await a.getByTestId('pairing-qr-open').hover()
    await Bun.sleep(400)
    await a.screenshot({ path: path.join(out, `pair-qr-hover-${theme}.png`) })
    // The QR enlarges over the dialog; Escape returns to the invitation without closing the dialog, and so does a click.
    if (process.env.PAIRING_FRAMES) {
      await a.getByTestId('pairing-qr-open').click()
      for (const ms of [40, 90, 140]) { await Bun.sleep(ms === 40 ? 40 : 50); await a.screenshot({ path: path.join(out, `pair-qr-zoom-frame${ms}-${theme}.png`) }) }
      await a.getByTestId('pairing-qr-zoom').click()
      await Bun.sleep(60)
      await a.screenshot({ path: path.join(out, `pair-qr-zoom-closing-${theme}.png`) })
      await Bun.sleep(600)
    }
    await click('pairing-qr-open')
    await a.getByTestId('pairing-qr-zoom').waitFor({ timeoutMs: 5_000 })
    await shot('pair-qr-zoom')
    await a.getByTestId('pairing-qr-zoom').press('escape')
    const gone = Date.now() + 3000
    while (await a.getByTestId('pairing-qr-zoom').count()) { assert.ok(Date.now() < gone, 'Escape closes the enlarged QR'); await Bun.sleep(50) }
    assert.equal(await a.getByTestId('pairing-copy').count(), 1, 'Escape leaves the dialog open')
    await click('pairing-qr-open')
    await a.getByTestId('pairing-qr-zoom').click()
    const closed = Date.now() + 3000
    while (await a.getByTestId('pairing-qr-zoom').count()) { assert.ok(Date.now() < closed, 'A click closes the enlarged QR'); await Bun.sleep(50) }
  } catch (error) {
    await a.screenshot({ path: path.join(out, `failed-${theme}.png`) }).catch(() => {})
    console.error(f.diagnostics())
    throw error
  } finally { await f.close(); rmSync(scratch, { recursive: true, force: true }) }
}
