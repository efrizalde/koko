// Native Windows/desktop benchmark for the chat WorkRun history. Launches the real GPUIX window on the
// synthetic fixture in scripts/bench-chat-native-app.tsx (no daemon, no user data), drives the "Worked for"
// disclosure and transcript scroll through the GPUIX automation client, and reports what the patched addon
// actually measures:
//   - click-to-bounds / click-to-painted-content latency for expanding the 50-group history
//   - retained native element counts and rendered test-id counts before/after expansion and during scroll
//   - [koko-work] renderMs/layoutMs, [koko-submit] frame intervals, [koko-frame] counts (no guessed FPS)
//   - first wheel packet to CPU paint, root phase times, process CPU and RSS
//   - JS bridge stats before/after scroll where the addon reports them
//
// Run from apps/gpuix:
//   bun scripts/bench-chat-native.ts
//   bun scripts/bench-chat-native.ts --sustained   (five round trips through expanded work)
//   bun scripts/bench-chat-native.ts --long-sweep  (two round trips crossing more page boundaries)
//   bun scripts/bench-chat-native.ts --root C:/path/to/baseline/apps/gpuix --json perf/chat-native-baseline.json
//
// --root points at a saved baseline apps/gpuix snapshot (src/ + node_modules + package.json); the runner
// copies it into a scratch directory with the fixture and its sibling packages/koko-client.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { launchFixture } from '../src/requests/harness.ts'

const argv = process.argv.slice(2)
const argValue = (name: string): string | undefined => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const CURRENT_GPU = path.resolve(import.meta.dir, '..')
const REPO = path.resolve(CURRENT_GPU, '../..')
const ROOT_ARG = argValue('--root')
// --inner edit|read|command|terminal measures native group and first preview toggles with motion by default.
const inner = argValue('--inner')
// --stream drives the production Markdown renderer with 100 appended chunks.
const streaming = argv.includes('--stream')
if (inner && !['edit', 'read', 'command', 'terminal'].includes(inner)) throw new Error('Expected edit, read, command or terminal')
const JSON_OUT = argValue('--json')
const SCRATCH_ROOT = mkdtempSync(path.join(tmpdir(), 'koko-chat-native-'))

function stageRoot(): { gpu: string; root: string } {
  if (!ROOT_ARG) return { gpu: CURRENT_GPU, root: REPO }
  const baselineGpu = path.resolve(ROOT_ARG)
  const stage = path.join(SCRATCH_ROOT, 'stage')
  const gpu = path.join(stage, 'apps', 'gpuix')
  mkdirSync(path.join(gpu, 'scripts'), { recursive: true })
  mkdirSync(path.join(stage, 'packages'), { recursive: true })
  mkdirSync(path.join(stage, 'scripts'), { recursive: true })
  cpSync(path.join(baselineGpu, 'src'), path.join(gpu, 'src'), { recursive: true })
  if (existsSync(path.join(baselineGpu, 'blood'))) cpSync(path.join(baselineGpu, 'blood'), path.join(gpu, 'blood'), { recursive: true })
  if (existsSync(path.join(baselineGpu, 'packaging'))) cpSync(path.join(baselineGpu, 'packaging'), path.join(gpu, 'packaging'), { recursive: true })
  for (const file of ['packaging/windows/lib.ts', 'packaging/release-tag.ts', 'blood/png.wasm', 'blood/viewport/viewport.wasm']) {
    const source = path.join(baselineGpu, file)
    if (existsSync(source)) cpSync(source, path.join(gpu, file))
  }
  cpSync(path.join(baselineGpu, 'package.json'), path.join(gpu, 'package.json'))
  cpSync(path.join(baselineGpu, 'tsconfig.json'), path.join(gpu, 'tsconfig.json'))
  cpSync(path.resolve(baselineGpu, '../../packages/koko-client'), path.join(stage, 'packages', 'koko-client'), { recursive: true })
  cpSync(path.join(REPO, 'scripts/install-remote.sh'), path.join(stage, 'scripts/install-remote.sh'))
  cpSync(path.join(CURRENT_GPU, 'scripts/bench-chat-native-app.tsx'), path.join(gpu, 'scripts/bench-chat-native-app.tsx'))
  symlinkSync(path.join(CURRENT_GPU, 'node_modules'), path.join(gpu, 'node_modules'), 'junction')
  return { gpu, root: stage }
}

const { gpu: GPU, root: ROOT } = stageRoot()
const dataDir = path.join(SCRATCH_ROOT, 'data')
const clientDir = path.join(SCRATCH_ROOT, 'client')
const credsDir = path.join(SCRATCH_ROOT, 'credentials')
for (const dir of [dataDir, clientDir, credsDir]) mkdirSync(dir, { recursive: true })

const nativeArch = process.platform === 'linux' ? `linux-${process.arch}-gnu` : process.platform === 'win32' ? `win32-${process.arch}-msvc` : `darwin-${process.arch}`
const addon = process.env.NAPI_RS_NATIVE_LIBRARY_PATH ?? path.join(CURRENT_GPU, 'native/build', `gpuix-native.${nativeArch}.node`)

const env: Record<string, string> = {
  KOKO_DATA_DIR: dataDir,
  KOKO_CLIENT_CONFIG_DIR: clientDir,
  KOKO_GPUIX_CREDENTIALS_DIR: credsDir,
  KOKO_URL: '',
  KOKO_TOKEN: '',
  KOKO_APPEARANCE: process.env.KOKO_APPEARANCE ?? 'dark',
  KOKO_REDUCED_MOTION: process.env.KOKO_REDUCED_MOTION ?? (inner ? '0' : '1'),
  KOKO_BENCH_INNER: inner ?? '',
  KOKO_BENCH_STREAM: streaming ? '1' : '',
  KOKO_GPUIX_ENVIRONMENT: 'local',
  GPUIX_BACKGROUND: '1',
  KOKO_FULL_RATE: '1',
  KOKO_FRAME_TIMES: '1',
  KOKO_FRAME_COSTS: '1',
  ...(existsSync(addon) ? { NAPI_RS_NATIVE_LIBRARY_PATH: addon } : {}),
}

const frameLines: { kind: string; line: string; receivedAt: number }[] = []
let stderr = ''
let remainder = ''
const run = await launchFixture(path.join(GPU, 'scripts', 'bench-chat-native-app.tsx'), env, {
  stderr: (chunk) => {
    stderr = (stderr + chunk).slice(-200_000)
    // The pipe can split a single Rust diagnostic across multiple chunks.
    const lines = (remainder + chunk).split('\n')
    remainder = lines.pop() ?? ''
    for (const line of lines) {
      const match = /\[(?:koko-(submit|work|frame|roots)|scroll-input-paint|scroll-layout-frame)\]/.exec(line)
      if (match) frameLines.push({ kind: match[1] ?? match[0], line, receivedAt: performance.now() })
    }
    if (process.env.CHAT_BENCH_NATIVE_STDERR === '1') process.stderr.write(chunk)
  },
})

const quantile = (values: number[], q: number) => {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))]!
}
const distribution = (values: number[]) => ({
  n: values.length,
  p50: quantile(values, 0.5),
  p95: quantile(values, 0.95),
  max: values.length ? Math.max(...values) : null,
})

function parseWindow(fromLine: number) {
  const lines = frameLines.slice(fromLine)
  const submits = lines.flatMap((entry) => {
    const m = /\[koko-submit\] ([\d.]+)/.exec(entry.line)
    return m ? [Number(m[1])] : []
  })
  const intervals = submits.slice(1).map((t, i) => t - submits[i]!)
  const work = lines.flatMap((entry) => {
    const m = /\[koko-work\] renderMs=([\d.]+) layoutMs=([\d.]+)(?: layoutCalls=(\d+))?/.exec(entry.line)
    return m ? [{ render: Number(m[1]), layout: Number(m[2]), calls: m[3] ? Number(m[3]) : null }] : []
  })
  const frameStamps = lines.flatMap((entry) => {
    const m = /\[koko-frame\] ([\d.]+)/.exec(entry.line)
    return m ? [Number(m[1])] : []
  })
  const frameIntervals = frameStamps.slice(1).map((t, i) => t - frameStamps[i]!)
  const input = lines.flatMap(({ line }) => {
    const m = /\[scroll-input-paint\] packets=\d+ firstMs=([\d.]+)/.exec(line)
    return m ? [Number(m[1])] : []
  })
  const cachedNodes = lines.flatMap(({ line }) => {
    const m = /\[scroll-layout-frame\] hits=\d+ nodes=(\d+)/.exec(line)
    return m ? [Number(m[1])] : []
  })
  // Root prepaint includes virtual row construction and layout. Do not
  // add layoutMs to the phase totals or treat CPU paint as presentation.
  const roots = lines.flatMap(({ line }) => {
    const m = /\[koko-roots\] requestMs=([\d.]+) prepaintMs=([\d.]+) paintMs=([\d.]+)/.exec(line)
    return m ? [{ request: Number(m[1]), prepaint: Number(m[2]), paint: Number(m[3]) }] : []
  })
  return {
    submits: submits.length,
    frameStamps: frameStamps.length,
    longFramesOver50ms: frameIntervals.filter((v) => v > 50).length,
    longFramesOver100ms: frameIntervals.filter((v) => v > 100).length,
    frameSpanMs: frameStamps.length > 1 ? frameStamps[frameStamps.length - 1]! - frameStamps[0]! : 0,
    submitIntervalMs: distribution(intervals),
    frameIntervalMs: distribution(frameIntervals),
    scrollInputToPaintMs: distribution(input),
    scrollPaintsOver60HzBudget: input.filter(ms => ms > 1000 / 60).length,
    cachedLayoutNodes: distribution(cachedNodes),
    rootRequestMs: distribution(roots.map(r => r.request)),
    rootPrepaintMs: distribution(roots.map(r => r.prepaint)),
    rootPaintMs: distribution(roots.map(r => r.paint)),
    workDraws: work.length,
    renderMs: distribution(work.map((w) => w.render)),
    layoutMs: distribution(work.map((w) => w.layout)),
    layoutCallsMax: work.length ? Math.max(...work.map((w) => w.calls ?? 0)) : null,
  }
}

async function control<T = Record<string, unknown>>(action: string, args: Record<string, unknown> = {}): Promise<T> {
  const { port } = JSON.parse(readFileSync(path.join(clientDir, 'chat-bench-control.json'), 'utf8')) as { port: number }
  const res = await fetch(`http://127.0.0.1:${port}`, { method: 'POST', body: JSON.stringify({ action, ...args }) })
  const body = await res.json() as T & { error?: string }
  if (!res.ok) throw new Error(`control ${action}: ${body.error ?? res.status}`)
  return body
}

const startedAt = new Date().toISOString()
let result: Record<string, unknown> | undefined
let stage = 'start'
try {
  const { app } = run
  const header = app.getByTestId(streaming ? 'bench-root' : 'worked-bench-turn')
  stage = 'wait header'
  await header.waitFor({ timeoutMs: 60_000 })
  await Bun.sleep(900)
  // Let continuous loop animations settle before measuring.
  await Bun.sleep(600)
  if (streaming) {
    stage = 'stream'
    const before = await control('metrics')
    const mark = frameLines.length
    const timing = await control('stream')
    const frames = parseWindow(mark)
    const after = await control('metrics')
    result = { kind: 'native streaming Markdown', startedAt, before, after, timing, frames }
  } else if (inner) {
    const samples = []
    for (let cycle = 0; cycle < 6; cycle++) {
      for (const [row, open] of [[false, true], [true, true], [true, false], [false, false]]) {
        stage = (row ? 'preview' : 'group') + (open ? 'Open' : 'Close')
        const mark = frameLines.length
        const timing = await control('toggle', { row, open })
        samples.push({ cycle, stage, ...timing, frames: parseWindow(mark) })
      }
    }
    result = { inner, startedAt, reducedMotion: env.KOKO_REDUCED_MOTION, samples }
  } else {
    result = await measureHistory()
  }
} catch (error) {
  result = { kind: 'native GPUIX window benchmark', platform: process.platform, startedAt, root: ROOT, stage, error: error instanceof Error ? error.message : String(error), stderrTail: stderr.slice(-1500) }
  process.exitCode = 1
} finally {
  await run.close().catch(() => {})
  await Bun.sleep(250)
  try { rmSync(SCRATCH_ROOT, { recursive: true, force: true }) } catch { /* Windows handle grace */ }
  const serialized = JSON.stringify(result, null, 2)
  if (JSON_OUT) writeFileSync(JSON_OUT, serialized + '\n')
  console.log(serialized)
}

// Tail following can put the first command outside the mounted pages.
// Every group has a distinct fixture command that disappears on collapse.
function isWorkCommand(line: string) {
  return line.includes('native-bench-marker-0') || /src\/part-\d+\.test\.ts/.test(line)
}

async function measureHistory() {
  const { app } = run
  const reversal = argv.includes('--long-sweep') ? 60 : argv.includes('--sustained') ? 24 : 0
  stage = 'metrics before'
  const before = await control('metrics')

  stage = 'expand click'
  let lineMark = frameLines.length
  const t0 = performance.now()
  const expandClick = await control<{ clickMs: number; bounds: { x: number; y: number; width: number; height: number } }>('click-header')
  const clickMs = expandClick.clickMs
  // First native draw after the click, from the [koko-work] stderr stream (received timestamp), not a fixed sleep.
  let firstDrawAfterClickMs: number | null = null
  let paintMs: number | null = null
  while (performance.now() - t0 < 45_000) {
    const firstWork = frameLines.slice(lineMark).find((entry) => entry.kind === 'work')
    if (firstDrawAfterClickMs === null && firstWork) firstDrawAfterClickMs = firstWork.receivedAt - t0
    const painted = await app.call('getPaintedText', {}) as { text: string[] }
    if (painted.text.some(isWorkCommand)) { paintMs = performance.now() - t0; break }
    await Bun.sleep(60)
  }
  await Bun.sleep(900)
  const expandWindow = parseWindow(lineMark)
  const afterExpand = await control('metrics')
  const expand = { clickMs, firstDrawAfterClickMs, paintMs }
  // Wait for the expand window's post-click work to go quiet so the next phase starts from rest.
  await Bun.sleep(1500)

  // Collapse: scroll back to the turn header, then click its fresh bounds so the expanded tree unmounts.
  stage = 'collapse prepare'
  await control('scroll-top')
  await Bun.sleep(700)
  stage = 'collapse click'
  lineMark = frameLines.length
  const collapseStart = performance.now()
  await control('click-header')
  let collapsePaintMs: number | null = null
  while (performance.now() - collapseStart < 30_000) {
    const painted = await app.call('getPaintedText', {}) as { text: string[] }
    if (!painted.text.some(isWorkCommand)) { collapsePaintMs = performance.now() - collapseStart; break }
    await Bun.sleep(60)
  }
  await Bun.sleep(900)
  const collapseWindow = parseWindow(lineMark)
  const collapse = { paintMs: collapsePaintMs }

  // Reopen with saved expansions (the expensive path the audit reproduced in JS).
  stage = 'reopen click'
  await control('scroll-top')
  await Bun.sleep(500)
  lineMark = frameLines.length
  const reopenStart = performance.now()
  const reopenClick = await control<{ clickMs: number }>('click-header')
  let reopenFirstDrawMs: number | null = null
  let reopenPaintMs: number | null = null
  while (performance.now() - reopenStart < 45_000) {
    const firstWork = frameLines.slice(lineMark).find((entry) => entry.kind === 'work')
    if (reopenFirstDrawMs === null && firstWork) reopenFirstDrawMs = firstWork.receivedAt - reopenStart
    const painted = await app.call('getPaintedText', {}) as { text: string[] }
    if (painted.text.some(isWorkCommand)) { reopenPaintMs = performance.now() - reopenStart; break }
    await Bun.sleep(60)
  }
  await Bun.sleep(900)
  const reopenWindow = parseWindow(lineMark)
  const afterReopen = await control('metrics')
  const expandReopened = { clickMs: reopenClick.clickMs, firstDrawAfterClickMs: reopenFirstDrawMs, paintMs: reopenPaintMs }
  await Bun.sleep(1500)

  // Scroll the expanded transcript with the automation wheel; read counts and scroll offsets where available.
  lineMark = frameLines.length
  stage = 'scroll bounds'
  const surfaceBounds = await app.getByTestId('transcript-surface').bounds()
  const point = { x: surfaceBounds.x + surfaceBounds.width / 2, y: surfaceBounds.y + surfaceBounds.height / 2 }
  const steps = reversal ? 240 : 40
  const anchors: unknown[] = []
  const retained: unknown[] = []
  const scrollStart = performance.now()
  stage = 'scroll wheel'
  for (let i = 0; i < steps; i++) {
    // The expanded fixture opens at the tail. Start upward to avoid measuring a clamped wheel.
    const delta = reversal ? (i % (2 * reversal) < reversal ? 100 : -100) : (i < steps / 2 ? -120 : 120)
    await app.mouse.wheel(point, 0, delta)
    await Bun.sleep(16)
    if (i % 8 === 7) {
      const light = await control<{ anchor: unknown; retained: unknown; bridge: unknown }>('light-metrics').catch(() => null)
      anchors.push(light?.anchor ?? null)
      retained.push(light ? { retained: light.retained, bridge: light.bridge } : null)
    }
  }
  const scrollElapsed = performance.now() - scrollStart
  await Bun.sleep(500)
  const scrollWindow = parseWindow(lineMark)
  const afterScroll = await control('metrics')

  return {
    kind: 'native GPUIX window benchmark on synthetic 50-group WorkRun history (real addon)',
    platform: process.platform,
    startedAt,
    root: ROOT,
    addon: existsSync(addon) ? addon : null,
    env: { appearance: env.KOKO_APPEARANCE, reducedMotion: env.KOKO_REDUCED_MOTION, fullRate: env.KOKO_FULL_RATE },
    before,
    afterExpand,
    afterReopen,
    afterScroll,
    expand,
    expandReopened,
    collapse,
    scroll: { seconds: scrollElapsed / 1000, steps, reverseEvery: reversal || steps / 2, anchors, retained },
    windows: { expand: expandWindow, expandReopened: reopenWindow, collapse: collapseWindow, scroll: scrollWindow },
  }
}
