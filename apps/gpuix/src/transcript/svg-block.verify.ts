// A settled svg fence in a real thread: the picture renders with the Preview/Source switch and an
// expand tab; an undrawable fence stays source with its note.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { EVIDENCE, launchLive, until } from './live.ts'
const out = process.env.KOKO_VERIFY_OUTPUT ?? `${EVIDENCE}/svg-block`
mkdirSync(out, { recursive: true })
for (const theme of ['dark', 'light'] as const) {
  const f = await launchLive({ theme, thread: 'SVG picture' })
  try {
    const app = f.app, count = (id: string) => app.getByTestId(id).count()
    await until(async () => (await count('svg-image')) >= 2, 'svg pictures', 30000)
    await app.screenshot({ path: `${out}/preview-${theme}.png` })
    assert.equal(await count('svg-note'), 0, 'no simplification note')
    await app.getByTestId('svg-source').click(); await Bun.sleep(400)
    await until(async () => (await count('code-body')) > 0, 'source view')
    await app.screenshot({ path: `${out}/source-${theme}.png` })
    await app.getByTestId('svg-preview').click(); await Bun.sleep(400)
    await until(async () => (await count('svg-image')) >= 2, 'preview again')
    await app.getByTestId('svg-expand').click(); await Bun.sleep(600)
    await until(async () => (await count('svg-tab-image')) > 0, 'picture tab')
    await app.screenshot({ path: `${out}/tab-${theme}.png` })
    console.log(`PASS ${theme}: pictures, Source/Preview switch, picture tab`)
  } catch (error) { console.log(f.diagnostics()); throw error } finally { await f.close() }
  const g = await launchLive({ theme, thread: 'SVG invalid' })
  try {
    await until(async () => (await g.app.getByTestId('svg-note').count()) > 0, 'fallback note', 30000)
    assert.equal(await g.app.getByTestId('svg-image').count(), 0)
    await g.app.screenshot({ path: `${out}/invalid-${theme}.png` })
    console.log(`PASS ${theme}: undrawable fence stays source with a note`)
  } finally { await g.close() }
}
process.exit(0)
