// Native smoke test for interruptions, keyboard dismissals and the hover return path.
// Run with bun src/composer/dismiss.verify.ts from apps/gpuix.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

for (const reduced of [false, true]) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'composer-dismiss-'))
  const f = await launchFixture(import.meta.dir + '/compact.fixture.tsx', {
    GPUIX_BACKGROUND: '1', COMPOSER_WIDTH: '768', KOKO_REDUCED_MOTION: reduced ? '1' : '0',
    KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_URL: '', KOKO_TOKEN: '',
  })
  const app = f.app
  const id = (name: string) => app.getByTestId(name)
  const until = async (condition: () => Promise<boolean>, reason: string) => {
    for (let frame = 0; frame < 60; frame++) {
      if (await condition()) return
      await app.clock.fastForward(16)
    }
    assert.fail(reason)
  }
  const exit = async (name: string) => {
    assert.equal(await id(name).count(), 1, name + ' unmounted before its exit')
    await until(async () => await id(name).count() === 0, name + ' did not finish exiting')
  }
  try {
    const pill = id('delivery-pill')
    await pill.waitFor()
    await app.mouse.move({ x: 350, y: 250 })
    const rest = await pill.bounds()
    // An early pointer event may precede the first painted hit target on Windows.
    await until(async () => {
      await pill.hover()
      return (await pill.bounds()).width > rest.width
    }, 'delivery hover missed the trigger')
    await until(async () => (await pill.bounds()).width > rest.width + 55, 'delivery label did not expand')
    await app.mouse.move({ x: 350, y: 250 })
    let intermediate = false
    await until(async () => {
      const box = await pill.bounds()
      assert.ok(Math.abs(box.x + box.width - rest.x - rest.width) <= 1, 'delivery icon moved')
      if (box.width > rest.width && box.width < rest.width + 55) intermediate = true
      return box.width === rest.width
    }, 'delivery pill did not return to rest')
    if (!reduced) assert.ok(intermediate, 'delivery label snapped shut')

    await pill.click()
    await id('delivery-steer').click()
    await exit('delivery-menu-menu')
    await pill.click()
    await id('delivery-menu-menu').press('escape')
    await pill.click()
    await id('delivery-queue').click()
    await exit('delivery-menu-menu')

    await id('composer-status').click()
    await id('composer-status-popover').press('escape')
    await exit('composer-status-popover')
    await id('diff-full').click()
    await id('diff-dialog').press('escape')
    await exit('diff-dialog')
    console.log('PASS composer dismissal', reduced ? 'reduced motion' : 'normal motion')
  } finally {
    await f.close()
    rmSync(scratch, { recursive: true, force: true })
  }
}
