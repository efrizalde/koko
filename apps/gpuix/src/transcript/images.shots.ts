// Drives the images fixture: a reply's Markdown image and the Read chip's viewer, for a Windows path, and captures both:
// `bun src/transcript/images.shots.ts` (PNGs go to KOKO_VERIFY_OUTPUT, else native/build/images). IMAGES_LENIENT=1 runs it
// against the fixed daemon's lenient flag; IMAGES_EXPECT=failed captures without asserting the images load (the old client).
// Needs a screen; every launch uses a scratch directory.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'

const out = path.resolve(process.env.KOKO_VERIFY_OUTPUT ?? 'native/build/images')
mkdirSync(out, { recursive: true })
const themes = (process.env.IMAGES_THEMES ?? 'dark,light').split(',').filter(Boolean)
const failed = process.env.IMAGES_EXPECT === 'failed'
const SHOT = 'C:\\Users\\sam\\AppData\\Local\\Temp\\shots\\checkout-dark.png'

for (const theme of themes) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'gpuix-images-'))
  const f = await launchFixture(path.join(import.meta.dir, 'images.fixture.tsx'), {
    GPUIX_BACKGROUND: '1', KOKO_NO_ACTIVATE: '1', KOKO_APPEARANCE: theme, KOKO_REDUCED_MOTION: '1', KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch,
    KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_URL: '', KOKO_TOKEN: '', KOKO_ENVIRONMENT_NAME: 'Studio', KOKO_WINDOW_SIZE: '1280x900',
    ...(process.env.IMAGES_LENIENT ? { IMAGES_LENIENT: process.env.IMAGES_LENIENT } : {}),
  })
  const a = f.app
  const shot = async (name: string) => { await a.mouse.move({ x: 1270, y: 890 }); await Bun.sleep(700); await a.screenshot({ path: path.join(out, `${name}-${theme}.png`) }); console.log(`shot ${name}-${theme}`) }
  try {
    await a.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
    // The reply's image: a picture once it loads, or the failure card.
    if (failed) await a.getByTestId('thread-image-failed').waitFor({ timeoutMs: 20_000 })
    else {
      await a.getByTestId('response-image').waitFor({ timeoutMs: 20_000 })
      assert.equal(await a.getByTestId('thread-image-failed').count(), 0, 'the reply image loads')
    }
    await shot('reply-image')
    // The Read chip opens the image viewer (or its failure card), titled with the file's name.
    const file = a.getByTestId(`file-chip-${SHOT.replace('dark', 'light')}`)
    const chip = failed ? file : a.getByTestId(`file-chip-${SHOT}`)
    // The Read sits in the turn's collapsed work row.
    if (!await chip.count()) { await a.getByText('Worked for 1m').click(); await Bun.sleep(400) }
    if (!await chip.count()) { await a.getByText('Read 2 images').click(); await Bun.sleep(400) }
    await chip.waitFor({ timeoutMs: 10_000 })
    await chip.click()
    if (failed) await Bun.sleep(2500)
    else await a.getByTestId('image-lightbox').waitFor({ timeoutMs: 15_000 })
    await shot('read-viewer')
    if (!failed) {
      await a.getByTestId('image-lightbox-close').click()
      const deadline = Date.now() + 5000
      while (await a.getByTestId('image-lightbox').count()) {
        assert.ok(Date.now() < deadline, 'the saved image viewer closed')
        await Bun.sleep(30)
      }
      await file.click()
      await a.getByTestId('image-lightbox').waitFor({ timeoutMs: 15_000 })
    }
  } catch (error) {
    await a.screenshot({ path: path.join(out, `failed-${theme}.png`) }).catch(() => {})
    console.error(f.diagnostics())
    throw error
  } finally { await f.close(); rmSync(scratch, { recursive: true, force: true }) }
}
