// Evidence captures of the summoned cards: `SHOT_THEMES=dark,glass-dark bun src/requests/summoned.shots.ts [mode…]`.
// Writes `<out>/<mode>-<theme>.png`. Themes: dark, light, glass-dark (whole-window glass at 83%).
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from './harness.ts'

const out = process.env.SHOT_OUT ?? '/Users/mymac/projects/ade/.koko-artifacts/ade-69-71/L-requests/ui'
const themes = (process.env.SHOT_THEMES ?? 'dark').split(',')
const ALL = ['login-ask', 'login-wait', 'login-terminal', 'login-paste', 'login-done', 'login-failed', 'login-remote-ask', 'login-remote-wait', 'login-remote-paste', 'login-remote-failed', 'password-sudo', 'password-wrong', 'password-passphrase', 'password-hostkey', 'password-git-user', 'password-git-pass', 'password-web', 'password-web-wrong', 'password-web-frame', 'password-web-code', 'permission-ask', 'permission-wait', 'permission-wait-added', 'permission-done', 'permission-off', 'permission-fda', 'deadline', 'deadline-paused', 'deadline-last', 'records', 'settings']
const modes = process.argv.slice(2).length ? process.argv.slice(2) : ALL
mkdirSync(out, { recursive: true })
for (const theme of themes) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-summoned-shots-'))
  const glass = theme.startsWith('glass')
  const fixture = await launchFixture(path.join(import.meta.dir, 'summoned.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KOKO_APPEARANCE: theme.endsWith('light') ? 'light' : 'dark', KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch,
    KOKO_URL: '', KOKO_TOKEN: '', KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_REDUCED_MOTION: '1', KOKO_OPEN_URL_LOG: path.join(scratch, 'opened.log'),
    ...(glass ? { FIXTURE_WALLPAPER: path.resolve(import.meta.dir, '../../../../assets/release-background.png'), KOKO_WINDOW_MATERIAL: 'window', KOKO_WINDOW_OPACITY: '83', KOKO_WINDOW_CONTENT_OPACITY: '83' } : { KOKO_OPAQUE: '1' }),
  })
  const app = fixture.app
  try {
    for (const mode of modes) {
      await app.getByTestId(`fixture-${mode}`).click()
      await app.clock.fastForward(600)
      if (mode === 'login-remote-paste') {
        await app.getByTestId('login-row-browser').click()
        for (let i = 0; i < 40 && !(await app.getByTestId('login-callback').count()); i++) { await app.clock.fastForward(100); await Bun.sleep(100) }
        await app.clock.fastForward(600)
      }
      await app.screenshot({ path: `${out}/${mode}-${theme}.png` })
      console.log('shot', mode, theme)
    }
  } finally { await fixture.close(); rmSync(scratch, { recursive: true, force: true }) }
}
