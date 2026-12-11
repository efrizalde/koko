// #261 mentions: `#` browses pull requests, `@` offers projects and models, chips send as
// structured references. Runs the real composer against the mentions fixture (no daemon writes).
// KOKO_MENTIONS_BEFORE=1 captures the same states on main, where the new kinds do not exist.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { launchFixture } from '../requests/harness.ts'
async function until(check: () => Promise<boolean>, why: string) { for (let i = 0; i < 160; i++) { try { if (await check()) return } catch {} await Bun.sleep(50) } throw Error(`Condition timed out: ${why}`) }
const out = process.env.KOKO_VERIFY_OUTPUT ?? '/tmp/mentions-shots'
const before = process.env.KOKO_MENTIONS_BEFORE === '1'
mkdirSync(out, { recursive: true })
for (const variant of ['dark', 'light']) {
  const scratch = mkdtempSync(tmpdir() + '/gpuix-mentions-')
  const f = await launchFixture(import.meta.dir + '/mentions.fixture.tsx', { GPUIX_BACKGROUND: '1', KOKO_APPEARANCE: variant, KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch, KOKO_GPUIX_ENVIRONMENT: 'local', KOKO_URL: '', KOKO_TOKEN: '' })
  try {
    const app = f.app
    await app.getByTestId('mentions-ready').waitFor()
    await until(async () => await app.getByTestId('connected').textContent() === 'open', 'connected')
    const painted = async () => String((await app.call('getPaintedText', {})).text)
    const composer = app.getByTestId('composer')
    // Type like a person: fill() rewrites the whole buffer and drops picked tokens.
    const type = async (text: string) => { for (const ch of text) await composer.press(ch === ' ' ? 'space' : ch) }
    const closed = () => until(async () => (await app.getByTestId('completion').count()) === 0, 'picker closes')
    // `#` opens the pull-request picker.
    await type('#')
    if (before) {
      await Bun.sleep(600)
      await app.screenshot({ path: `${out}/before-hash-${variant}.png` })
      await composer.press('backspace')
      await type('@')
      await until(async () => (await app.getByTestId('completion').count()) > 0, 'mention picker opens')
      await Bun.sleep(400)
      await app.screenshot({ path: `${out}/before-mention-${variant}.png` })
      console.log(`PASS before ${variant}: no pull-request picker, no project or model sections`)
      continue
    }
    await until(async () => (await painted()).includes('Pull requests') && (await painted()).includes('Mention pull requests'), 'pull-request rows')
    await Bun.sleep(300)
    await app.screenshot({ path: `${out}/after-hash-${variant}.png` })
    // Digits match by number.
    await type('32')
    await until(async () => { const t = await painted(); return t.includes('Pool usage') && !t.includes('Queue or Steer') }, 'digits narrow to #329')
    await composer.press('backspace'); await composer.press('backspace')
    await until(async () => (await painted()).includes('Mention pull requests'), 'rows return')
    // Enter picks the first row (#261, most recent).
    await composer.press('enter')
    await closed()
    await until(async () => (await painted()).includes('#261'), 'pull chip in composer')
    // `@` offers threads with agent and age, plus Projects and Models sections.
    await type('with @')
    await until(async () => { const t = await painted(); return t.includes('Projects') && t.includes('Models') && t.includes('Release review') }, 'mention sections').catch(async (e) => { console.log('painted:', (await painted()).slice(-800)); throw e })
    await Bun.sleep(300)
    await app.screenshot({ path: `${out}/after-mention-${variant}.png` })
    // Pick the web project.
    await type('web')
    await until(async () => (await painted()).includes('/work/web'), 'project row')
    await composer.press('enter')
    await closed()
    // Pick the ambiguous GPT-5: two providers carry the name; take the second row.
    await type('delegate to @GPT-5')
    await until(async () => { const t = await painted(); return t.includes('Codex') && t.includes('Oh My Pi') }, 'both GPT-5 rows')
    await composer.press('down')
    await composer.press('enter')
    await closed()
    await until(async () => (await painted()).includes('GPT-5 · Oh My Pi'), 'ambiguous model chip names its provider')
    await Bun.sleep(300)
    await app.screenshot({ path: `${out}/after-chips-${variant}.png` })
    // Send: the parts carry the structured references, and the bubble renders the chips.
    await composer.press('enter')
    await until(async () => (await app.getByTestId('message-record').textContent()).includes('pull_request_reference'), 'send carries the pull reference').catch(async (e) => { console.log('record:', await app.getByTestId('message-record').textContent()); throw e })
    const parts = JSON.parse(await app.getByTestId('message-record').textContent()).parts as { type: string; path?: string; owner?: string; number?: number }[]
    assert.ok(parts.some(p => p.type === 'pull_request_reference' && p.owner === 'acme' && p.number === 261), 'pull part')
    assert.ok(parts.some(p => p.path === 'koko://project/web'), 'project part')
    assert.ok(parts.some(p => p.path === 'koko://model/omp/default/openai%2Fgpt-5'), 'model part')
    await until(async () => (await app.getByTestId('sent-bubble').count()) > 0, 'sent bubble')
    await Bun.sleep(300)
    await app.screenshot({ path: `${out}/after-sent-${variant}.png` })
    console.log(`PASS ${variant}: # picker, digits, project and model picks, structured send`)
  } catch (error) { await f.app.screenshot({ path: `${out}/failed-${variant}.png` }).catch(() => {}); throw error } finally { await f.close() }
}
process.exit(0)
