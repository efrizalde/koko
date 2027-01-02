// Pictures of remote control for review: `SHOT_OUT=dir FIXTURE_SCREEN=picture.json bun src/screen/screen.shots.ts [mode…]`.
// FIXTURE_SCREEN is a `ScreenPicture` as JSON, shown as the other computer's screen. Writes `<mode>-<theme>.png`.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

const out = process.env.SHOT_OUT ?? path.join(tmpdir(), 'koko-screen-shots')
const themes = (process.env.SHOT_THEMES ?? 'dark,light').split(',')
const ALL = ['host-off', 'host-on', 'host-new', 'host-live', 'host-permissions', 'host-unsupported', 'host-remote', 'host-asked', 'host-asked-watch', 'view-asking', 'view-live', 'view-watch-only', 'view-covered', 'view-stopped', 'view-refused']
const modes = process.argv.slice(2).length ? process.argv.slice(2) : ALL
mkdirSync(out, { recursive: true })
for (const theme of themes) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-screen-shots-'))
  const fixture = await launchFixture(path.join(import.meta.dir, 'screen.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KOKO_APPEARANCE: theme, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch,
    KOKO_URL: '', KOKO_TOKEN: '', KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_REDUCED_MOTION: '1', KOKO_OPAQUE: '1',
    ...(process.env.FIXTURE_WIDTH ? { FIXTURE_WIDTH: process.env.FIXTURE_WIDTH } : {}), ...(process.env.FIXTURE_SCREEN ? { FIXTURE_SCREEN: process.env.FIXTURE_SCREEN } : {}), ...(process.env.FIXTURE_LOG ? { FIXTURE_LOG: process.env.FIXTURE_LOG } : {}),
  })
  const { app } = fixture
  try {
    await app.getByTestId('fixture-host-off').waitFor({ timeoutMs: 20_000 })
    for (const mode of modes) {
      for (const leave of ['screen-disconnect', 'screen-close']) if (await app.getByTestId(leave).count()) await app.getByTestId(leave).click()
      if (await app.getByTestId('screen-question').count()) { await Bun.sleep(900); await app.getByTestId('screen-deny').click(); await Bun.sleep(300) }
      await app.getByTestId(`fixture-${mode}`).click()
      await Bun.sleep(1_200)
      await app.screenshot({ path: `${out}/${mode}-${theme}.png` })
      console.log('shot', mode, theme)
    }
  } finally { await fixture.close(); rmSync(scratch, { recursive: true, force: true }) }
}
