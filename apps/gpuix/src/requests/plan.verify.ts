// The checklist above the composer, through the real request stack: `bun src/requests/plan.verify.ts [dark|light] [width]`.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture, waitForPainted } from './harness.ts'

const out = process.env.KOKO_VERIFY_OUTPUT ?? path.join(tmpdir(), 'koko-plan')
mkdirSync(out, { recursive: true })
const [onlyTheme, onlyWidth] = process.argv.slice(2)

async function check(theme: string, width: number) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'plan-strip-'))
  const f = await launchFixture(import.meta.dir + '/plan.fixture.tsx', {
    GPUIX_BACKGROUND: '1', PLAN_WIDTH: String(width), KOKO_APPEARANCE: theme, KOKO_WINDOW_MATERIAL: width === 768 ? 'window' : 'solid', KOKO_REDUCED_MOTION: '1',
    KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_URL: '', KOKO_TOKEN: '',
  })
  const a = f.app
  const id = (name: string) => a.getByTestId(name)
  // Let entrances and swaps settle, so a frame shows what the reader sees.
  const settle = async () => { for (let i = 0; i < 24; i++) { await a.clock.fastForward(32); await Bun.sleep(16) } }
  const snap = async (name: string) => { await settle(); return a.screenshot({ path: path.join(out, `${name}-${theme}-${width}.png`) }) }
  const gone = async (name: string) => {
    const deadline = Date.now() + 5000
    while (await id(name).count()) { assert.ok(Date.now() < deadline, `${name} should leave`); await a.clock.fastForward(32) }
  }
  try {
    await id('connected').waitFor()
    await id('start').click()
    await id('plan-strip').waitFor()
    await waitForPainted(a, 'Showing the checklist')
    await waitForPainted(a, '2/5')
    assert.equal(await id('plan-list').count(), 0, 'closed until the reader opens it')
    await snap('closed')
    const strip = await id('plan-strip').bounds(), composer = await id('composer-editor').bounds()
    assert.ok(strip.y + strip.height <= composer.y && strip.height === 36, 'one line, clear of the composer')

    await id('plan-toggle').click()
    await id('plan-list').waitFor()
    await snap('open')
    const rows = await Promise.all([1, 4].map(n => id(`plan-step-${n}`).bounds()))
    assert.equal(rows[0]!.height, 28)
    if (width < 600) assert.ok(rows[1]!.height > 28, 'a long step wraps')
    await id('advance').click()
    await waitForPainted(a, '3/5')
    await id('plan-toggle').hover()
    await snap('advanced')
    await id('advance').click()
    await id('advance').click()
    await waitForPainted(a, '5/5')
    await id('plan-toggle').press('enter')
    await gone('plan-list')
    await waitForPainted(a, 'All 5 tasks done')
    await snap('finished')

    await id('queue').click()
    await id('start').click()
    await waitForPainted(a, '2/5')
    if (await id('queued-follow').count()) await id('composer-tray-toggle').click()
    await gone('queued-follow')
    await snap('with-queue-folded')
    await id('composer-tray-toggle').click()
    await id('queued-follow').waitFor()
    await snap('with-queue')
    assert.ok((await id('queued-follow').bounds()).y < (await id('plan-strip').bounds()).y, 'the plan stays next to the composer')
    await id('unqueue').click()
    await gone('queued-follow')

    await id('long').click()
    await waitForPainted(a, '9/14')
    await id('plan-toggle').click()
    await id('plan-list').waitFor()
    await a.clock.fastForward(64)
    await snap('long')
    const list = await id('plan-list').bounds(), next = await id('plan-step-12').bounds()
    assert.ok(next.y >= list.y - 1 && next.y + next.height <= list.y + list.height + 1, 'a long list opens on the current step and the two after it')

    await id('approve').click()
    await gone('plan-strip')
    await snap('approval')
    await id('start').click()
    await id('plan-strip').waitFor()
    await id('next-turn').click()
    await gone('plan-strip')
    await id('start').click()
    await id('plan-strip').waitFor()
    await id('end').click()
    await gone('plan-strip')
    console.log('PASS plan strip', theme, width)
  } catch (error) {
    await snap('failed').catch(e => console.error('no screenshot', String(e)))
    console.error((await a.call('getPaintedText', {})).text.slice(0, 60))
    console.error('FAIL plan strip', theme, width, error, f.diagnostics().slice(-1500))
    process.exitCode = 1
  } finally {
    await f.close()
    rmSync(scratch, { recursive: true, force: true })
  }
}
const cases = ['dark', 'light'].flatMap(theme => [768, 390].map(width => [theme, width] as const))
  .filter(([theme, width]) => (!onlyTheme || theme === onlyTheme) && (!onlyWidth || String(width) === onlyWidth))
await Promise.all(cases.map(([theme, width]) => check(theme, width)))
process.exit()
