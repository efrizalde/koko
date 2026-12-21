// Wheel cost of a Markdown file preview in the native headless GPUI renderer: the real
// `MarkdownPreview` on copies of the `perf/markdown/seed.ts` section, scrolled by real wheel
// events. Run: `bun perf/preview-scroll/bench.tsx [sections...]`; `BENCH_OUTLINE=0` leaves the
// outline rail out.
//
// The test renderer has no Markdown document worker, so every section draws as the plain native
// `<markdown>` element (the preview's own fallback), and no layout observers, so `observeLayout`
// stands in for them: after each frame it reads every observed element's real bounds and calls back
// on a change, as native does after layout. Compare runs of this script with each other, not with
// the packaged app's absolute numbers. Use the stock `@gpuix/native` test renderer: a release
// build of the patched addon does not paint headless.
import { Profiler } from 'react'
import { createTestRoot } from '@gpuix/react/testing'
import { ThemeProvider } from '../../src/ui.tsx'
import { MarkdownPreview } from '../../src/dock/MarkdownPreview.tsx'

const section = (n: number) => `## Section ${n}\n\nA long document with **bold**, _emphasis_, [global reference][ref] and inline \`code\`. 😀é\n\n- First item\n  continuation\n  - Nested item\n- [x] Completed task\n\n> A quote\n>\n> Nested **formatting**.\n\n| Name | Count |\n| --- | ---: |\n| Row ${n} | ${n} |\n\n\`\`\`typescript\n/* multiline\ncomment */\nexport const item${n} = { count: ${n} };\n\`\`\`\n\n`
const documentOf = (sections: number) => `# Bench document\n\n${Array.from({ length: sections }, (_, n) => section(n)).join('')}[ref]: #bench-reference\n`

const WIDTH = 1100, HEIGHT = 800, WHEELS = Number(process.env.BENCH_WHEELS ?? 60), DELTA = -60
const pct = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]!
const silence = console.error
console.error = process.env.BENCH_DEBUG ? silence : () => {}

type Observer = { target: number | { testId: string } | null; callback: (error: Error | null, event: unknown) => void; last: string }
/** Layout observers over the test renderer's real bounds, delivered once per frame like native's. */
function observeLayout(renderer: ReturnType<typeof createTestRoot>['renderer']) {
  const observers = new Map<number, Observer>()
  let token = 0, frameNo = 0
  Object.assign(renderer, {
    addLayoutObserver: (target: Observer['target'], callback: Observer['callback']) => { observers.set(++token, { target, callback, last: '' }); return token },
    removeLayoutObserver: (id: number) => { observers.delete(id) },
    isLayoutObserverActive: () => true,
  })
  return () => {
    frameNo++
    for (const observer of [...observers.values()]) {
      if (observer.target === null) {
        const size = renderer.getWindowSize(), key = `${size.width}x${size.height}`
        if (key !== observer.last) { observer.last = key; observer.callback(null, { ...size, scaleFactor: 1, frame: frameNo }) }
        continue
      }
      const id = typeof observer.target === 'number' ? observer.target : renderer.findByTestId(observer.target.testId)?.id
      const rect = id == null ? null : renderer.getElementBounds(id)
      const key = rect ? `${rect.x},${rect.y},${rect.width},${rect.height}` : 'none'
      if (key === observer.last) continue
      observer.last = key
      observer.callback(null, { elementId: id ?? null, rect, clippedRect: rect, frame: frameNo })
    }
  }
}

async function run(sections: number) {
  const source = documentOf(sections)
  const { renderer, render, unmount } = createTestRoot({ width: WIDTH, height: HEIGHT })
  const deliver = observeLayout(renderer)
  let renders = 0, reactMs = 0
  const frame = () => { renderer.flush(); renderer.dispatchNativeEvents(); deliver(); renderer.flush() }
  const settle = async (rounds: number) => { for (let i = 0; i < rounds; i++) { await Bun.sleep(4); frame() } }
  const mountStart = performance.now()
  render(<ThemeProvider><div testId="bench-host" style={{ display: 'flex', width: WIDTH, height: HEIGHT }}>
    <Profiler id="preview" onRender={(_id, _phase, actual) => { renders++; reactMs += actual }}>
      <MarkdownPreview source={source} file="bench.md" outline={process.env.BENCH_OUTLINE !== '0'} />
    </Profiler>
  </div></ThemeProvider>)
  frame()
  const mountMs = performance.now() - mountStart
  // Settle until the preview stops committing (sections parse through a bounded queue), so the
  // samples measure scrolling, not the tail of the first parse.
  let quiet = 0, settleFrames = 0
  while (quiet < 20 && settleFrames < 4000) { const before = renders; await settle(1); settleFrames++; quiet = renders === before ? quiet + 1 : 0 }
  const list = renderer.findByTestId('dock-file-content')!
  // A virtual list reports no bounds headless; its host box does, and the wheel lands in the document.
  const box = renderer.getElementBounds(renderer.findByTestId('bench-host')!.id)!
  const x = box.x + 300, y = box.y + box.height / 2
  // Warm the scroll path, then sample.
  for (let i = 0; i < 10; i++) { renderer.dispatchScrollWheel(x, y, 0, DELTA); frame() }
  renders = 0
  // Each sample is the native frame a wheel tick costs (GPUI build, layout, paint). The observer
  // delivery and React commit that follow are untimed here: headless, every bounds read forces a
  // layout, which the app's cached geometry does not. React's share is the Profiler's actual time.
  const samples: number[] = []
  reactMs = 0
  for (let i = 0; i < WHEELS; i++) {
    const start = performance.now()
    renderer.dispatchScrollWheel(x, y, 0, DELTA)
    renderer.flush()
    samples.push(performance.now() - start)
    renderer.dispatchNativeEvents(); deliver(); renderer.flush()
  }
  const scrollReactMs = reactMs
  const scrollRenders = renders
  // A click in the document's left padding (no drag, never on a link, which would open the
  // browser): the press claims the selection surface.
  renders = 0; reactMs = 0
  const padX = box.x + 4
  renderer.nativeSimulateMouseDown(padX, y); frame()
  renderer.nativeSimulateMouseUp(padX, y); frame()
  await settle(2)
  const offset = renderer.getListScrollTop(list.id) ?? renderer.getScrollOffset(list.id)
  console.log(JSON.stringify({
    sections, kib: Math.round(Buffer.byteLength(source) / 1024), mountMs: Math.round(mountMs), settleFrames,
    wheel: { p50: +pct(samples, 0.5).toFixed(2), p95: +pct(samples, 0.95).toFixed(2), max: +Math.max(...samples).toFixed(2), over16: samples.filter(ms => ms > 16.7).length },
    previewRendersPerWheels: `${scrollRenders}/${WHEELS}`, previewReactMs: +scrollReactMs.toFixed(1), click: { previewRenders: renders, previewReactMs: +reactMs.toFixed(1) },
    elements: renderer.getRetainedElementCount(), scrolled: offset,
  }))
  unmount()
}

const sizes = process.argv.slice(2).map(Number).filter(Boolean)
for (const sections of sizes.length ? sizes : [20, 200, 1000]) await run(sections)
console.error = silence
process.exit(0)
