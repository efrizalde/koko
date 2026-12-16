import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from './harness.ts'

const out = path.resolve(import.meta.dir, '../../../../.koko-artifacts/schedule')
mkdirSync(out, { recursive: true })
for (const theme of ['light', 'dark']) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-schedule-'))
  const fixture = await launchFixture(path.join(import.meta.dir, 'schedule.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KOKO_APPEARANCE: theme, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch,
    KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_URL: '', KOKO_TOKEN: '', KOKO_GPUIX_ENVIRONMENT: 'local',
    KOKO_REDUCED_MOTION: '1', KOKO_OPAQUE: '1',
  })
  const { app } = fixture
  try {
    for (const mode of ['default', 'revised', 'edit', 'expanded', 'error', 'busy', 'narrow']) {
      await app.getByTestId('fixture-' + mode).click()
      await app.getByTestId('showing-' + mode).waitFor({ timeoutMs: 4000 })
      if (mode === 'edit') await app.getByTestId('schedule-choice-1').click()
      if (mode === 'expanded') await app.getByTestId('schedule-expand').click()
      await app.clock.fastForward(300)
      if (mode === 'edit') await app.getByTestId('schedule-preset').waitFor({ timeoutMs: 4000 })
      if (mode === 'expanded') await app.getByTestId('schedule-less').waitFor({ timeoutMs: 4000 })
      await app.clock.fastForward(300)
      await app.screenshot({ path: out + '/' + mode + '-' + theme + '.png' })
    }
  } finally {
    await fixture.close()
    rmSync(scratch, { recursive: true, force: true })
  }
}
