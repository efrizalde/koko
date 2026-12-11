// A settled svg fence in a real thread: the picture renders with the Preview/Source switch and an
// expand tab; an undrawable fence stays source with its note. One launch per state, so no
// scrolling gymnastics: the tall source view would push its own header off screen.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { EVIDENCE, launchLive, until } from './live.ts'
const out = process.env.KOKO_VERIFY_OUTPUT ?? `${EVIDENCE}/svg-block`
mkdirSync(out, { recursive: true })
/** The capture call can time out on a slow first frame; a few tries settle it. */
async function shot(app: Awaited<ReturnType<typeof launchLive>>['app'], path: string) {
  for (let attempt = 0; ; attempt++) {
    try { await app.screenshot({ path }); return } catch (error) { if (attempt >= 4) throw error; await Bun.sleep(1000) }
  }
}
for (const theme of ['dark', 'light'] as const) {
  const tapFirst = async (app: Awaited<ReturnType<typeof launchLive>>['app'], id: string) => {
    const nodes = await app.getByTestId(id).all()
    const boxes = await Promise.all(nodes.map(async node => (await app.call('getBounds', { elementId: node.id })).bounds as { x: number; y: number; width: number; height: number } | null))
    const box = boxes.filter(Boolean).sort((a, b) => a!.y - b!.y)[0]!
    await app.mouse.click({ x: box.x + box.width / 2, y: box.y + box.height / 2 })
  }
  const f = await launchLive({ theme, thread: 'SVG picture' })
  try {
    const app = f.app, count = (id: string) => app.getByTestId(id).count()
    await until(async () => (await count('svg-image')) >= 2, 'svg pictures', 30000)
    await shot(app, `${out}/preview-${theme}.png`)
    assert.equal(await count('svg-note'), 0, 'no simplification note')
    await tapFirst(app, 'svg-source'); await Bun.sleep(400)
    await until(async () => (await count('code-body')) > 0, 'source view')
    assert.equal(await count('svg-image'), 1, 'the other picture still draws')
    await shot(app, `${out}/source-${theme}.png`)
    console.log(`PASS ${theme}: pictures render, Source switch shows the markup`)
  } catch (error) { console.log(f.diagnostics()); throw error } finally { await f.close() }
  const g = await launchLive({ theme, thread: 'SVG picture' })
  try {
    const app = g.app, count = (id: string) => app.getByTestId(id).count()
    await until(async () => (await count('svg-image')) >= 2, 'svg pictures', 30000)
    await tapFirst(app, 'svg-expand'); await Bun.sleep(600)
    await until(async () => (await count('svg-tab-image')) > 0, 'picture tab')
    await shot(app, `${out}/tab-${theme}.png`)
    console.log(`PASS ${theme}: expand opens the picture tab`)
  } catch (error) { console.log(g.diagnostics()); throw error } finally { await g.close() }
  const h = await launchLive({ theme, thread: 'SVG invalid' })
  try {
    await until(async () => (await h.app.getByTestId('svg-note').count()) > 0, 'fallback note', 30000)
    assert.equal(await h.app.getByTestId('svg-image').count(), 0)
    await shot(h.app, `${out}/invalid-${theme}.png`)
    console.log(`PASS ${theme}: undrawable fence stays source with a note`)
  } finally { await h.close() }
}
process.exit(0)
