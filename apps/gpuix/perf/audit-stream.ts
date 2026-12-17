import { SEEN_KEY } from '../src/platform/whatsNew.ts'
import { desktopVersion } from '../src/shell/daemon.ts'
import { actionFixture } from '../src/pulls/verify.fixture.ts'
import { launchFixture } from '../src/requests/harness.ts'
import { distribution } from './bench/model.ts'
import { tmpdir } from 'node:os'
import { Telemetry } from './bench/telemetry.ts'
import { join } from 'node:path'

const monitor = process.env.KOKO_PRESENTMON
const fixture = actionFixture({})
const telemetry = new Telemetry()
let f: Awaited<ReturnType<typeof launchFixture>> | undefined
try {
  const prefs = join(fixture.env.KOKO_CLIENT_CONFIG_DIR, 'app.json')
  // A clean launch must stay unobstructed. Measure release notes separately.
  const upgrade = process.argv.includes('--upgrade')
  if (upgrade) await Bun.write(prefs, JSON.stringify({ [SEEN_KEY]: '0.0.1' }))
  const start = performance.now()
  f = await launchFixture(join(import.meta.dir, '../src/main.tsx'), {
    ...fixture.env, KOKO_WHATS_NEW: '', GPUIX_BACKGROUND: monitor ? '0' : '1', NODE_ENV: 'production', KOKO_FRAME_TIMES: '1', KOKO_FRAME_COSTS: '1',
    KOKO_GPUIX_THREAD: 'linked', KOKO_WINDOW_SIZE: '1280x800',
  }, { stderr: telemetry.stderr })
  await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 20000 })
  console.log('shell ms', performance.now() - start, 'pid', f.pid)
  const painted = async (text: string) => {
    const deadline = performance.now() + 8000
    while (performance.now() < deadline) {
      if ((await f!.app.call('getPaintedText', {})).text.join(' ').includes(text)) return
      await Bun.sleep(16)
    }
    throw Error('Missing painted marker ' + text)
  }
  await painted('Linked conversation')
  console.log('linked ms', performance.now() - start)
  const deadline = performance.now() + 8000
  while (!fixture.params.some(p => p.method === "events.subscribe" && p.params.thread_id === "linked")) {
    if (performance.now() > deadline) throw Error("No thread subscription")
    await Bun.sleep(16)
  }
  const dialog = f.app.getByTestId('whats-new')
  if (upgrade) await dialog.waitFor({ timeoutMs: 8000 })
  fixture.startStream()
  fixture.stream('First marker ')
  await painted('First marker')
  const usage = () => Bun.spawnSync(['powershell.exe', '-NoProfile', '-Command', 'Get-Process -Id ' + f!.pid + ' | Select-Object CPU,WS | ConvertTo-Json -Compress']).stdout.toString().trim()
  if (process.platform === 'win32') console.log('before', usage())
  const csv = join(tmpdir(), 'koko-display-' + Date.now() + '-' + f.pid + '.csv')
  const capture = monitor && Bun.spawn([monitor, '--process_id', String(f.pid), '--session_name', 'koko-' + f.pid, '--timed', '6', '--terminate_after_timed', '--no_track_gpu', '--no_console_stats', '--output_file', csv], { stderr: 'inherit' })
  const mark = telemetry.mark()
  const begin = performance.now()
  for (let i = 0; i < 150; i++) {
    await Bun.sleep(Math.max(0, begin + i * 40 - performance.now()))
    fixture.stream(' **Step ' + i + '** with inline code. ')
  }
  const last = performance.now()
  const tail = telemetry.mark()
  fixture.stream(' LastMarker')
  await painted('LastMarker')
  const elapsed = performance.now() - begin
  const tailMs = performance.now() - last
  const { frames, work } = telemetry.result(mark)
  if (frames.count < 2 || work.renderMs.p95 == null) throw Error('Missing native frame telemetry')
  const visible = (await dialog.count()) > 0
  if (visible !== upgrade || (await Bun.file(prefs).json())[SEEN_KEY] !== desktopVersion()) {
    throw Error('Unexpected release dialog or version marker. Discard this sample.')
  }
  console.log('release dialog', visible)
  console.log({
    elapsed, tailMs, tailRenders: telemetry.costs.length - tail.costs,
    submissionsPerSecond: frames.count * 1000 / elapsed, frames, render: work.renderMs, layout: work.layoutMs,
  })
  if (process.platform === 'win32') console.log('after', usage())
  if (capture) {
    if (await capture.exited !== 0) throw Error('PresentMon capture failed')
    const [header, ...rows] = (await Bun.file(csv).text()).trim().split(/\r?\n/)
    const columns = header!.split(',')
    const time = columns.indexOf('MsBetweenDisplayChange')
    const chain = columns.indexOf('SwapChainAddress')
    const samples = rows.map(row => row.split(','))
    if (time < 0 || chain < 0 || new Set(samples.map(row => row[chain])).size !== 1) {
      throw Error('Expected one PresentMon 2.6 swap chain in ' + csv)
    }
    const intervals = samples.map(row => Number(row[time])).filter(ms => Number.isFinite(ms) && ms > 0)
    const spanMs = intervals.reduce((sum, ms) => sum + ms, 0)
    if (!spanMs) throw Error('No display intervals in ' + csv)
    console.log({
      csv, displayIntervals: intervals.length, spanMs, displayedFps: intervals.length * 1000 / spanMs,
      displayMs: distribution(intervals), over33: intervals.filter(ms => ms > 33).length,
    })
  }
} finally {
  await f?.close()
  fixture.close()
}
