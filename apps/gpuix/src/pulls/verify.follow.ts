/** Following a pull request (#210): the detail menu toggle and the row mark. Mock RPC only. */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { launchFixture } from '../requests/harness.ts'
import { captureWindow } from '../transcript/live.ts'
import { actionFixture } from './verify.fixture.ts'

const mode = process.argv.includes('--light') ? 'light' : 'dark'
const out = process.env.KOKO_VERIFY_OUTPUT ?? '/tmp/koko-verify-follow'
mkdirSync(out, { recursive: true })
const fixture = actionFixture()
const f = await launchFixture(path.join(import.meta.dir, '../main.tsx'), { ...fixture.env, KOKO_APPEARANCE: mode, KOKO_WINDOW_SIZE: '1100x850' })
const a = f.app
const shot = async (name: string) => { const file = `${out}/${name}-${mode}.png`; try { captureWindow(f.pid, file) } catch { await a.screenshot({ path: file }) } }
const click = async (id: string) => { await a.getByTestId(id).waitFor({ timeoutMs: 10000 }); await a.getByTestId(id).click(); await Bun.sleep(450) }
try {
  await a.getByTestId('app-ready').waitFor({ timeoutMs: 60000 })
  await click('rail-pulls')
  await click('pr-row-108')
  await a.getByTestId('pr-summary').waitFor({ timeoutMs: 10000 })
  assert.equal(await a.getByTestId('pr-following').count(), 0, 'not following yet')
  await click('pr-more-trigger')
  await a.getByTestId('pr-follow').waitFor({ timeoutMs: 5000 })
  await shot('1-follow-menu')
  await click('pr-follow')
  await shot('2-following-menu')
  await a.getByTestId('pr-follow').press('escape'); await Bun.sleep(300)
  await a.getByTestId('pr-following').waitFor({ timeoutMs: 5000 })
  await shot('3-following-row')
  // Unfollow from the same menu clears the row mark.
  await click('pr-more-trigger')
  await click('pr-follow')
  await a.getByTestId('pr-follow').press('escape'); await Bun.sleep(300)
  assert.equal(await a.getByTestId('pr-following').count(), 0, 'unfollowed')
  console.log(`PASS ${mode}: follow toggle, row mark, unfollow`)
} catch (error) {
  await shot('failure').catch(() => {})
  console.log(f.diagnostics())
  throw error
} finally { await f.close(); fixture.close() }
process.exit(0)
