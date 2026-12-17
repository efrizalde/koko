import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture, waitForPainted } from '../requests/harness.ts'

const out = process.env.KOKO_VERIFY_OUTPUT ?? path.join(tmpdir(), 'koko-composer')
mkdirSync(out, { recursive: true })
for (const theme of ['dark', 'light']) for (const width of [768, 390]) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'composer-compact-'))
  const f = await launchFixture(import.meta.dir + '/compact.fixture.tsx', {
    GPUIX_BACKGROUND: '1', COMPOSER_WIDTH: String(width), KOKO_APPEARANCE: theme, KOKO_WINDOW_MATERIAL: width === 768 ? 'window' : 'solid', KOKO_REDUCED_MOTION: '1',
    KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_URL: '', KOKO_TOKEN: '',
  })
  const a = f.app
  const id = (name: string) => a.getByTestId(name)
  const snap = (name: string) => a.screenshot({ path: path.join(out, name + '-' + theme + '-' + width + '.png') })
  const checkOrder = async () => {
    const circle = await id('composer-status').bounds()
    const access = await id('mode-picker').bounds()
    const model = await id('model-picker').bounds()
    assert.ok(circle.x + circle.width <= access.x && access.x + access.width <= model.x,
      'context, permissions and model should appear in that order')
  }
  try {
    await id('composer-status').waitFor()
    await checkOrder()
    await id('diff-toggle').waitFor()
    await snap('attached')
    await a.mouse.wheel({ x: width / 2, y: 400 }, 0, -200)
    await waitForPainted(a, '14. The conversation')
    await id('composer').fill('Check the new layout')
    const deadline = Date.now() + 5000
    while (await id('composer-placeholder').count()) {
      assert.ok(Date.now() < deadline, 'placeholder still visible while typing')
      await a.clock.fastForward(16)
    }
    await snap('typing')
    await id('composer').fill('')
    await id('composer-placeholder').waitFor()
    await id('diff-toggle').click()
    await id('flat').click()
    await id('composer-model-tab').hover()
    await checkOrder()
    await snap('flat')
    assert.equal(await id('diff-add').count(), 0)
    await id('diff-toggle').click()
    assert.equal(await id('diff-add').count(), 2)
    await id('diff-full').click()
    await id('diff-dialog').waitFor()
    await id('diff-next').click()
    await id('diff-prev').click()
    await id('diff-dialog').press('escape')
    await id('delivery-pill').click()
    await id('delivery-steer').click()
    await id('delivery-pill').click()
    await id('delivery-queue').click()
    await id('interaction-picker').click()
    await id('interaction-default').click()
    await id('ask').click()
    if (width > 600) await id('question-inline-1').waitFor()
    await id('question-option-1').click()
    await waitForPainted(a, 'Add a note')
    await snap('question')
    await id('question-row-custom').click()
    await id('ask').click()
    await id('tray').click()
    await id('composer-tray-toggle').waitFor()
    await id('runtime-task-checks').hover()
    await id('runtime-task-stop-checks').waitFor()
    await id('queued-follow').waitFor()
    await checkOrder()
    await snap('activity')
    await id('composer-tray-toggle').click()
    await id('composer-status').click()
    await id('composer-last-turn').waitFor()
    const popup = id('composer-status-popover')
    await popup.hover()
    await waitForPainted(a, 'Account limits')
    const bounds = await popup.bounds()
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, 'context popup must stay inside the window')
    await snap('usage')
    await popup.press('escape')
    await id('legacy').click()
    await id('stash-toggle').waitFor()
    const footer = await id('composer-footer').bounds()
    const field = await id('composer').bounds()
    assert.ok(field.height >= 38, 'Legacy starts at two lines')
    for (const name of ['composer-plus', 'mode-picker', 'composer-shortcuts', 'composer-status', 'model-picker', 'stop']) {
      const control = await id(name).bounds()
      assert.ok(control.y >= footer.y && control.x >= footer.x && control.x + control.width <= footer.x + footer.width, name + ' must fit the legacy toolbar')
    }
    await snap('legacy')
    console.log('PASS compact composer', theme, width)
  } catch (error) {
    await snap('failed')
    throw error
  } finally {
    await f.close()
    rmSync(scratch, { recursive: true, force: true })
  }
}
