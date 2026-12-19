// Side questions above a running thread's composer: an answered card and one still reading, in both themes and at a
// phone width; then a typed `/btw` asks instead of sending and leaves the composer empty.
//
//   bun src/aside/aside.verify.ts   (KOKO_VERIFY_OUTPUT=<dir> keeps the screenshots)
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

const out = process.env.KOKO_VERIFY_OUTPUT ?? path.join(tmpdir(), 'koko-aside')
mkdirSync(out, { recursive: true })
for (const theme of ['dark', 'light']) for (const width of [768, 390]) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'aside-'))
  const f = await launchFixture(import.meta.dir + '/aside.fixture.tsx', {
    GPUIX_BACKGROUND: '1', COMPOSER_WIDTH: String(width), KOKO_APPEARANCE: theme, KOKO_WINDOW_MATERIAL: 'solid', KOKO_REDUCED_MOTION: '1',
    KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_URL: '', KOKO_TOKEN: '',
  })
  const a = f.app
  const id = (name: string) => a.getByTestId(name)
  try {
    await id('composer').waitFor({ timeoutMs: 60_000 })
    await id('aside-answer').waitFor()
    await id('aside-asking').waitFor()
    assert.equal(await id('aside-card').count(), 2, 'both side questions show above the composer')
    const card = await id('aside-answer').bounds()
    const composer = await id('composer').bounds()
    assert.ok(card.y + card.height <= composer.y, 'the cards sit above the composer')
    await a.screenshot({ path: path.join(out, `aside-${theme}-${width}.png`) })

    // A typed /btw asks beside the turn: a third card, and the prompt is empty again (nothing was sent).
    await id('composer').fill('/btw is the build green?')
    await id('composer').press('enter')
    await id('composer-placeholder').waitFor()
    assert.equal(await id('aside-card').count(), 3, 'the typed question became a third card')
    assert.equal(await a.getByText('is the build green?').count(), 1, 'the card shows the question without /btw')
    await id('aside-dismiss-0').click()
    assert.equal(await id('aside-card').count(), 2, 'dismiss closes one card')
  } finally {
    await a.close()
  }
}
console.log(`[aside] screenshots in ${out}`)
