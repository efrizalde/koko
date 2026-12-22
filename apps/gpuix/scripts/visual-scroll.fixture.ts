// The real app on a scratch daemon for `visual-scroll-check.ts`: once the check writes `KOKO_VISUAL_SCROLL_PRESS`, the
// thread's live page gets one press, so its state differs from the daemon's picture of it. With `KOKO_VISUAL_SCROLL_STALL`
// JS is then busy half of the time, as it is while a long reply streams in.
import './visual-send.fixture.ts'
import { existsSync } from 'node:fs'
import { webHost } from '../src/native/webview.ts'
const press = process.env.KOKO_VISUAL_SCROLL_PRESS!
const timer = setInterval(() => {
  if (!existsSync(press)) return
  clearInterval(timer)
  for (const id of webHost.documents()) if (id.startsWith('visual:')) webHost.send(id, { kind: 'koko-visual-click', x: 200, y: 100 })
}, 50)
if (process.env.KOKO_VISUAL_SCROLL_STALL) setInterval(() => { if (!existsSync(press)) return; const end = performance.now() + 120; while (performance.now() < end) { /* busy */ } }, 240)
