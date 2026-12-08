// Focus moves a virtual list like `scrollIntoView({ block: "nearest" })`: focusing a row that is fully visible leaves the
// list where it is (a click focuses on mouse-down, so a jump there sent the mouse-up to another row); a row partly or
// wholly off screen comes in only as far as the nearest edge. `--baseline` prints what an older addon does.
//   bun native/focus-reveal-check.ts
import '../src/native/local-build.ts'
import { launch, settled, capture, outputDir } from './check-harness.ts'
import path from 'node:path'
import assert from 'node:assert/strict'

const out = outputDir('focus-reveal')
const baseline = process.argv.includes('--baseline')
const f = await launch(path.join(import.meta.dir, 'focus-reveal-lab.tsx')), a = f.app
const top = async (row: number) => (await a.getByTestId(`row-${row}`).bounds().catch(() => null))?.y ?? null
const focus = async (row: number) => a.call('focus', { elementId: (await a.getByTestId(`row-${row}`).element()).id })
const results: Record<string, unknown> = {}
const check = (ok: boolean, message: string) => { if (!baseline) assert.ok(ok, message); else if (!ok) console.log(`baseline: ${message} does not hold`) }
try {
  await a.getByTestId('ready').waitFor({ timeoutMs: 30000 })
  await a.getByTestId('row-0').waitFor()
  await Bun.sleep(300)
  const view = await a.getByTestId('viewport').bounds()
  const inner = { top: view.y + 1, bottom: view.y + view.height - 1 }
  // Scroll 130 px: row 3 is cut by the top edge, rows 4–9 are whole, row 10 is cut by the bottom edge.
  const middle = { x: view.x + view.width / 2, y: view.y + view.height / 2 }
  await a.mouse.move(middle)
  const start = (await top(0))!
  for (let moved = 0, i = 0; moved < 130 && i < 40; i++) {
    await a.mouse.wheel(middle, 0, -Math.min(10, 130 - moved)); await Bun.sleep(20)
    moved = start - ((await top(4))! - 160)
  }
  await Bun.sleep(200)
  const at = async () => (await top(5))!
  const rest = await at()
  results.rest = rest - inner.top

  // A whole row: nothing moves.
  await focus(6)
  await Bun.sleep(300)
  results.visible = (await at()) - rest
  check((await settled(at, y => y !== rest, 400)) === rest, 'focusing a fully visible row leaves the list where it is')

  // A row below the viewport: it comes up until its bottom meets the bottom edge.
  await focus(14)
  const below = await settled(async () => (await top(14)) ?? Number.POSITIVE_INFINITY, y => y + 40 <= inner.bottom + 1.5)
  results.below = below + 40 - inner.bottom
  check(Math.abs(below + 40 - inner.bottom) <= 1.5, `a row below comes to the bottom edge (bottom ${below + 40}, edge ${inner.bottom})`)

  // A row above the viewport: it comes down until its top meets the top edge.
  await focus(2)
  const above = await settled(async () => (await top(2)) ?? Number.NEGATIVE_INFINITY, y => y >= inner.top - 1.5)
  results.above = above - inner.top
  check(Math.abs(above - inner.top) <= 1.5, `a row above comes to the top edge (top ${above}, edge ${inner.top})`)

  // Focus back on a whole row again: still nothing moves.
  const now = (await top(4))!
  await focus(4)
  await Bun.sleep(300)
  results.visibleAgain = (await top(4))! - now
  check((await top(4)) === now, 'focusing a fully visible row after a reveal leaves the list where it is')
  await capture(f, path.join(out, `${baseline ? 'before' : 'after'}.png`))
  console.log(JSON.stringify(results))
  if (!baseline) console.log('ok  focus leaves a visible row in place and reveals others at the nearest edge')
} catch (error) { console.error(f.diagnostics()); throw error } finally { await f.close() }
