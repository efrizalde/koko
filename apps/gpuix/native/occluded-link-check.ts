// A painted card over Markdown links (the floating composer over the transcript): a click on the card reaches the card,
// never a link underneath it, in single-run text and in an inline flow; a link outside the card still opens; the wheel
// over the card still scrolls the list underneath (#324/#325). `--baseline` prints what an older addon does.
//   bun native/occluded-link-check.ts
import '../src/native/local-build.ts'
import { launch, settled, capture, outputDir } from './check-harness.ts'
import path from 'node:path'
import assert from 'node:assert/strict'

const out = outputDir('occluded-link')
const baseline = process.argv.includes('--baseline')
for (const theme of ['dark', 'light']) {
  const f = await launch(path.join(import.meta.dir, 'occluded-link-lab.tsx'), { KOKO_APPEARANCE: theme }), a = f.app
  const text = async (id: string) => (await a.getByTestId(id).textContent()) ?? ''
  const result: Record<string, unknown> = { theme }
  try {
    await a.getByTestId('ready').waitFor({ timeoutMs: 30000 })
    await a.getByTestId('row-0').waitFor()
    await Bun.sleep(300)
    const card = await a.getByTestId('card').bounds()
    // The rows the card covers: every point tried below is on a link word (each row's text is one long link).
    const points = [0.2, 0.45, 0.7].flatMap(fy => [40, 120].map(dx => ({ x: card.x + dx, y: card.y + card.height * fy })))
    for (const point of points) { await a.mouse.move(point); await Bun.sleep(60); await a.mouse.click(point) }
    const clicks = await settled(() => text('card-clicks'), value => value === `card ${points.length}`)
    await Bun.sleep(200)
    result.cardClicks = clicks
    result.linksUnderCard = await text('clicked')
    await capture(f, path.join(out, `${baseline ? 'before' : 'after'}-${theme}.png`))

    // A link the card does not cover still opens.
    const first = await a.getByTestId('row-0').bounds()
    await a.mouse.move({ x: first.x + 40, y: first.y + 12 }); await Bun.sleep(60)
    await a.mouse.click({ x: first.x + 40, y: first.y + 12 })
    result.uncovered = await settled(() => text('clicked'), value => value.split(' ').includes('row-0'))

    // The wheel over the card scrolls the list behind it.
    const before = (await a.getByTestId('row-0').bounds()).y
    await a.mouse.move({ x: card.x + card.width / 2, y: card.y + card.height / 2 })
    for (let i = 0; i < 3; i++) { await a.mouse.wheel({ x: card.x + card.width / 2, y: card.y + card.height / 2 }, 0, -40); await Bun.sleep(30) }
    const after = await settled(async () => (await a.getByTestId('row-0').bounds().catch(() => null))?.y ?? Number.NEGATIVE_INFINITY, y => y < before - 20)
    result.wheel = { before, after }
    console.log(JSON.stringify(result))
    if (!baseline) {
      assert.equal(clicks, `card ${points.length}`, 'every click on the card reaches the card')
      assert.equal(result.linksUnderCard, 'none', 'no click on the card opens a link underneath it')
      assert.ok((result.uncovered as string).split(' ').includes('row-0'), 'a link outside the card opens')
      assert.ok(after < before - 20, `the wheel over the card scrolls the list underneath (${before} → ${after})`)
      console.log(`ok  ${theme}: card clicks stay on the card, links outside open, the wheel scrolls through`)
    }
  } catch (error) { console.error(f.diagnostics()); throw error } finally { await f.close() }
}
