/**
 * Evidence captures for #175 (editor tab save state): the seeded fixture holds
 * the dirty, saving, reloading, saved, and clean tabs in one strip.
 *
 *   bun scripts/tabs-save-state-shots.ts --out <dir>
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { capture, launch, type Fixture } from '../native/check-harness.ts'
import { waitForPainted } from '../src/requests/harness.ts'

const argv = process.argv.slice(2)
const at = argv.indexOf('--out')
if (at < 0 || !argv[at + 1]) throw Error('--out is required')
const out = path.resolve(argv[at + 1]!)
const appRoot = path.resolve(path.join(import.meta.dir, '..'))

async function run(variant: 'dark' | 'light') {
  const f: Fixture = await launch(path.join(appRoot, 'src/kit/tabsSaveState.fixture.tsx'), {
    KOKO_APPEARANCE: variant,
    KOKO_HEADLESS: '1',
    KOKO_REDUCED_MOTION: '1',
  })
  try {
    await f.app.getByTestId('tabs-save-state').waitFor({ timeoutMs: 60_000 })
    await waitForPainted(f.app, 'Editor tabs', 30_000)
    await Bun.sleep(600)
    for (const id of ['tab-saving-status', 'tab-reloading-status', 'tab-saved-status']) {
      assert.equal(await f.app.getByTestId(id).count(), 1, `${id} shows in the close slot`)
    }
    await capture(f, path.join(out, `tabs-save-state-${variant}.png`))
    console.log(`shot tabs-save-state-${variant}`)
  } catch (error) {
    console.error(f.diagnostics())
    throw error
  } finally {
    await f.close().catch(() => {})
  }
}

const variants = (process.env.SHOT_VARIANTS?.split(',') ?? ['dark', 'light']) as ('dark' | 'light')[]
for (const variant of variants) await run(variant)
console.log('done')
process.exit(0)
