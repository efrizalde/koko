import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from './harness.ts'

const out = path.resolve(import.meta.dir, '../../../../.koko-artifacts/schedule')
mkdirSync(out, { recursive: true })
const modes = process.argv.length > 2 ? process.argv.slice(2) : ['default', 'revised', 'edit', 'expanded', 'error', 'busy', 'narrow', 'narrow-wrap', 'narrow-edit', 'note', 'tooltip', 'action-tooltip', 'settings', 'weekly-edit', 'once-edit', 'cron-edit', 'interval-edit', 'tiny', 'tiny-edit', 'permission-edit']
for (const theme of (process.env.SCHEDULE_THEMES ?? 'light,dark').split(',')) for (const mode of modes) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-schedule-'))
  const fixture = await launchFixture(path.join(import.meta.dir, 'schedule.fixture.tsx'), {
    SCHEDULE_MODE: mode, GPUIX_BACKGROUND: '1', KOKO_APPEARANCE: theme, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch,
    KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_URL: '', KOKO_TOKEN: '', KOKO_GPUIX_ENVIRONMENT: 'local',
    KOKO_REDUCED_MOTION: '1', KOKO_OPAQUE: '1',
  })
  const { app } = fixture
  try {
    await app.getByTestId(mode === 'busy' ? 'schedule-busy' : 'schedule-card').waitFor({ timeoutMs: 5000 })
    await app.clock.fastForward(300)
    if (mode.endsWith('edit')) {
      await app.getByTestId('schedule-choice-1').click()
      await app.getByTestId('schedule-preset').waitFor({ timeoutMs: 4000 })
      if (mode === 'permission-edit') {
        await app.getByTestId('schedule-permission').click()
        await app.getByTestId('mode-auto').waitFor({ timeoutMs: 4000 })
      }
      const repeat = { 'weekly-edit': 'days', 'once-edit': 'once', 'cron-edit': 'cron', 'interval-edit': 'every_hours' }[mode]
      if (repeat) {
        await app.getByTestId('schedule-preset').click()
        await app.getByTestId('schedule-preset-' + repeat).click()
        const control = { days: 'day-1', once: 'date', cron: 'cron', every_hours: 'hours' }[repeat]
        await app.getByTestId('schedule-' + control).waitFor({ timeoutMs: 4000 })
      }
    } else if (mode === 'settings') {
      const card = app.getByTestId('schedule-card')
      await card.press('right')
      await card.press('right')
      await card.press('enter')
      await app.getByTestId('schedule-target').waitFor({ timeoutMs: 4000 })
      await app.getByTestId('schedule-target').click()
      await app.getByTestId('schedule-target-any').waitFor({ timeoutMs: 4000 })
    } else if (mode === 'expanded') {
      await app.getByTestId('schedule-expand').click()
      await app.getByTestId('schedule-less').waitFor({ timeoutMs: 4000 })
    } else if (mode === 'note') {
      await app.getByTestId('schedule-note').click()
      await app.getByTestId('schedule-reason').waitFor({ timeoutMs: 4000 })
    } else if (mode.endsWith('tooltip')) {
      const target = await app.getByTestId(mode === 'tooltip' ? 'schedule-expand' : 'schedule-choice-1').center()
      await app.mouse.move({ ...target, x: target.x - 6 })
      await app.mouse.move(target)
      await app.getByTestId('tooltip').waitFor({ timeoutMs: 4000 })
    }
    await app.clock.fastForward(300)
    await app.screenshot({ path: out + '/' + mode + '-' + theme + '.png' })
    if (mode === 'default' || mode === 'tiny' || mode === 'narrow') {
      const time = await app.getByTestId('schedule-time').bounds()
      const card = await app.getByTestId('schedule-card').bounds()
      assert.ok(time.width > card.width / 2, 'Schedule time and timezone must use the space beside the clock')
      assert.ok(time.height < 100, 'Schedule time must not wrap one character per line')
    }
    if (mode === 'note') {
      // An abandoned reason must not be sent by a later rejection.
      await app.getByTestId('schedule-reason').fill('Discard me')
      await app.getByTestId('schedule-choice-1').click()
      await app.getByTestId('schedule-preset').waitFor({ timeoutMs: 4000 })
      await app.getByTestId('schedule-choice-1').click()
      await app.getByTestId('schedule-note').waitFor({ timeoutMs: 4000 })
      await app.getByTestId('schedule-card').press('4')
      await app.getByTestId('reject-alone').waitFor({ timeoutMs: 4000 })
    }
    if (mode === 'narrow-wrap') {
      await app.getByTestId('schedule-expand').waitFor({ timeoutMs: 4000 })
    }
    if (mode === 'narrow') {
      // Move left through Ask for changes to Edit.
      const card = app.getByTestId('schedule-card')
      await card.press('left')
      await card.press('left')
      await card.press('enter')
      await app.getByTestId('schedule-thread').waitFor({ timeoutMs: 4000 })
    }
    console.log('Captured', mode, theme)
  } finally {
    await fixture.close()
    rmSync(scratch, { recursive: true, force: true })
  }
}
