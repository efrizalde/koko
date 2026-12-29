// Evidence captures for Your message color (#270): `SHOT_OUT=<dir> bun src/settings/ownBubbleColor.shots.ts`.
// Writes `<out>/<mode>-<theme>.png` for default, a preset, and a strong custom hex, dark and light.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

const out = process.env.SHOT_OUT ?? '/tmp/own-bubble-shots'
const modes = ['default', 'blue', 'custom']
mkdirSync(out, { recursive: true })
for (const theme of ['dark', 'light']) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-own-bubble-shots-'))
  const fixture = await launchFixture(path.join(import.meta.dir, 'ownBubbleColor.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KOKO_APPEARANCE: theme, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch,
    KOKO_URL: '', KOKO_TOKEN: '', KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_REDUCED_MOTION: '1', KOKO_OPAQUE: '1',
  })
  try {
    for (const mode of modes) {
      await fixture.app.getByTestId(`fixture-${mode}`).click()
      await fixture.app.clock.fastForward(1500)
      await Bun.sleep(600)
      await fixture.app.screenshot({ path: `${out}/${mode}-${theme}.png` })
      console.log('shot', mode, theme)
      if (mode === 'custom') {
        await fixture.app.getByTestId('settings-own-bubble-custom').click()
        await fixture.app.clock.fastForward(1500)
        await Bun.sleep(600)
        await fixture.app.screenshot({ path: `${out}/custom-field-${theme}.png` })
        console.log('shot custom-field', theme)
      }
    }
  } finally { await fixture.close(); rmSync(scratch, { recursive: true, force: true }) }
}
