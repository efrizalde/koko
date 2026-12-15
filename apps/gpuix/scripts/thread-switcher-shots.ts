/**
 * Evidence captures for #553 (recent-thread switcher): the seeded fixture
 * holds the preview open over four used threads. The archived thread must
 * not list, rows carry status, project and machine, and the current thread
 * is marked.
 *
 *   bun scripts/thread-switcher-shots.ts --out <dir>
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
const painted = async (f: Fixture) => (await f.app.call('getPaintedText', {})).text.join('\n')

async function run(variant: 'dark' | 'light') {
  const f = await launch(path.join(appRoot, 'src/nav/threadSwitcher.fixture.tsx'), {
    KOKO_APPEARANCE: variant,
    KOKO_HEADLESS: '1',
    KOKO_REDUCED_MOTION: '1',
  })
  try {
    await f.app.getByTestId('thread-switcher').waitFor({ timeoutMs: 60_000 })
    await waitForPainted(f.app, 'Plan the release train', 30_000)
    await Bun.sleep(600)
    const text = await painted(f)
    for (const expected of ['Implement the switcher', 'Working', 'Plan the release train', 'Done', 'Review the open pull requests', 'Needs input', 'Draft the launch essay', 'field-notes', 'Current']) {
      assert.ok(text.includes(expected), `preview lists ${expected}`)
    }
    assert.ok(!text.includes('Archived experiment'), 'archived thread must not list')
    await capture(f, path.join(out, `thread-switcher-${variant}.png`))
    console.log(`shot thread-switcher-${variant}`)
  } catch (error) {
    console.error('PAINTED AT FAILURE:\n' + (await painted(f).catch(() => '')).slice(0, 3000))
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
