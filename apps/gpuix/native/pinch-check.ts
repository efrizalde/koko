// A trackpad pinch zooms the image viewer about the pinch centre (macOS magnify, Linux pinch gestures: GPUI's
// PinchEvent, sent here with `simulatePinch`); a pinch back out returns to fit. A plain wheel never zooms.
//   bun native/pinch-check.ts
import '../src/native/local-build.ts'
import { launch, settled, capture, outputDir } from './check-harness.ts'
import path from 'node:path'
import assert from 'node:assert/strict'

const out = outputDir('pinch')
const f = await launch(path.join(import.meta.dir, 'pinch-lab.tsx')), a = f.app
const percent = async () => Number(((await a.getByTestId('image-tab-zoom-hud-percent').textContent()) ?? '').replace(/\D/g, ''))
try {
  await a.getByTestId('ready').waitFor({ timeoutMs: 30000 })
  assert.equal(await a.getByTestId('has-pinch').textContent(), 'native pinch', 'the addon has simulatePinch')
  await a.getByTestId('image-tab-zoom-hud-percent').waitFor()
  await Bun.sleep(300)
  const fit = await percent()
  const pane = await a.getByTestId('image-tab-zoom').bounds()
  const middle = { x: pane.x + pane.width / 2, y: pane.y + pane.height / 2 }
  // A plain wheel pans (nothing to pan at fit) and never zooms.
  await a.mouse.move(middle)
  for (let i = 0; i < 3; i++) { await a.mouse.wheel(middle, 0, 40); await Bun.sleep(30) }
  await Bun.sleep(200)
  assert.equal(await percent(), fit, 'a plain wheel does not zoom')
  await a.getByTestId('pinch-in').click()
  const zoomed = await settled(percent, value => value > fit)
  assert.ok(Math.abs(zoomed - fit * 1.1 ** 4) <= 2, `four 10 % pinch steps zoom from ${fit}% to about ${Math.round(fit * 1.1 ** 4)}% (${zoomed}%)`)
  await capture(f, path.join(out, 'pinched.png'))
  for (let i = 0; i < 6; i++) await a.getByTestId('pinch-out').click()
  const back = await settled(percent, value => value === fit)
  assert.equal(back, fit, 'pinching out stops at fit')
  console.log(JSON.stringify({ fit, zoomed, back }))
  console.log('ok  a pinch zooms about its centre and pinching out returns to fit; a plain wheel does not zoom')
} catch (error) { console.error(f.diagnostics()); throw error } finally { await f.close() }
