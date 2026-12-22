// Captures the check's window as DWM composes it, off the check's own thread so the wheel keeps its pace, and reads one
// strip of each frame: where the page is, which state it shows, and where the caption under it is. ffmpeg's `gfxcapture`
// (8.0 and later) records every composed frame of this window alone; without it, PrintWindow samples about 20 a second
// and can pair a page and a row from two neighbouring frames. It records from `start` to `stop`; `take` answers with the
// frames since the last one.
import { captureColumn, findWindow, windowOf } from '../native/win-input.ts'
declare const self: Worker

/** Window points; `at` in ms. */
export type ScrollFrame = { at: number; state: 'fresh' | 'stale' | 'none'; top: number; bottom: number; caption: number }
export type ScrollCapture = { every: boolean; frames: ScrollFrame[] }
type Start = { pid: number; captionX: number; width: number }
const is = (p: readonly number[], q: readonly number[]) => p.every((v, i) => Math.abs(v - q[i]!) < 50)
const ffmpeg = Bun.which('ffmpeg')
const records = !!ffmpeg && Bun.spawnSync([ffmpeg, '-hide_banner', '-h', 'filter=gfxcapture']).stdout.toString().includes('hwnd')
let running = false, stop = () => {}, frames: ScrollFrame[] = []

function read(rows: number, pixel: (y: number) => readonly number[], ink: (y: number) => boolean, unit: number): ScrollFrame {
  let top = -1, bottom = -1, fresh = 0, stale = 0
  for (let y = 0; y < rows; y++) {
    const p = pixel(y), green = is(p, [0, 200, 0]), red = is(p, [200, 0, 0])
    if (!green && !red) continue
    if (top < 0) top = y
    bottom = y + 1
    if (green) fresh++; else stale++
  }
  // The first ink of the caption row below the page: it moves with the chat, the page with the native host.
  let caption = -1
  if (bottom > 0) for (let y = bottom + Math.ceil(4 / unit); y < rows; y++) if (ink(y)) { caption = y; break }
  return { at: performance.now(), state: top < 0 ? 'none' : fresh >= stale ? 'fresh' : 'stale', top: top * unit, bottom: bottom * unit, caption: caption * unit }
}

async function record({ pid, captionX, width }: Start) {
  const hwnd = findWindow(pid), { client, scale } = windowOf(hwnd), c = client(), px = (points: number) => Math.round(points * scale)
  const left = px(captionX - 8), w = px(width + 16) & ~1, h = c.height & ~1, size = w * h * 4
  const source = `gfxcapture=hwnd=${hwnd}:capture_cursor=0:max_framerate=240:crop_left=${left}:crop_right=${c.width - left - w}:crop_bottom=${c.height - h},hwdownload,format=bgra`
  const child = Bun.spawn([ffmpeg!, '-hide_banner', '-loglevel', 'error', '-filter_complex', source, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-'], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' })
  stop = () => { child.stdin.write('q'); child.stdin.end() }
  const buffer = new Uint8Array(size), ink = px(8), edge = px(2), inside = px(12)
  let filled = 0
  for await (const chunk of child.stdout) for (let at = 0; at < chunk.length;) {
    const take = Math.min(size - filled, chunk.length - at)
    buffer.set(chunk.subarray(at, at + take), filled); filled += take; at += take
    if (filled < size) break
    filled = 0
    const pixel = (x: number, y: number) => { const i = (y * w + x) * 4; return [buffer[i + 2]!, buffer[i + 1]!, buffer[i]!] as const }
    const inked = (y: number) => { const e = pixel(edge, y); for (let x = ink; x < w - ink; x += 2) if (pixel(x, y).some((v, i) => Math.abs(v - e[i]!) > 40)) return true; return false }
    frames.push(read(h, y => pixel(inside, y), inked, 1 / scale))
  }
}

async function sample({ pid, captionX, width }: Start) {
  const window = windowOf(findWindow(pid))
  running = true; stop = () => { running = false }
  while (running) {
    const { column, ink } = captureColumn(window, captionX + 4, captionX, width)
    frames.push(read(ink.length, y => column[y]!, y => ink[y]!, 1))
    await Bun.sleep(1)
  }
}

self.onmessage = async (event: MessageEvent<({ op: 'start' } & Start) | { op: 'take' } | { op: 'stop' }>) => {
  const data = event.data
  if (data.op === 'stop') { stop(); return }
  if (data.op === 'take') { self.postMessage({ every: records, frames } satisfies ScrollCapture); frames = []; return }
  await (records ? record(data) : sample(data))
}
