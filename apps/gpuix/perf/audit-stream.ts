import { SEEN_KEY } from '../src/platform/whatsNew.ts'
import { releaseEntryFor } from '../src/platform/releaseHistory.ts'
import { desktopVersion } from '../src/shell/daemon.ts'
import { actionFixture } from '../src/pulls/verify.fixture.ts'
import { launchFixture } from '../src/requests/harness.ts'
import { distribution } from './bench/model.ts'
import { presentationOverlap } from './bench/present.ts'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { Telemetry } from './bench/telemetry.ts'
import { join } from 'node:path'

const monitor = process.env.KOKO_PRESENTMON
const focus = process.argv.includes('--foreground')
// Keep the original live-tail workload comparable. A completion event bypasses the live reveal buffer.
const completeAtMarker = process.argv.includes('--complete-at-marker')
const gpu = process.argv.includes('--gpu')
const minutes = Number(process.argv.find(arg => arg.startsWith('--minutes='))?.split('=')[1] ?? 0)
const entry = process.env.KOKO_AUDIT_EXE ?? join(import.meta.dir, '../src/main.tsx')
if (minutes && process.platform !== 'win32') throw Error('Process sampling requires Windows')
if (!Number.isInteger(minutes) || minutes < 0 || minutes > 60) throw Error('Expected --minutes=1 to 60')
if ((focus || gpu) && (!monitor || process.platform !== 'win32')) throw Error('Set KOKO_PRESENTMON on Windows')
const fixture = actionFixture({})
const telemetry = new Telemetry()
let hookError = false
let f: Awaited<ReturnType<typeof launchFixture>> | undefined
try {
  const prefs = join(fixture.env.KOKO_CLIENT_CONFIG_DIR, 'app.json')
  // A clean launch must stay unobstructed. Measure release notes separately.
  const upgrade = process.argv.includes('--upgrade')
  if (upgrade) await Bun.write(prefs, JSON.stringify({ [SEEN_KEY]: '0.0.1' }))
  const start = performance.now()
  const spawnAt = Date.now()
  f = await launchFixture(entry, {
    ...fixture.env, KOKO_WHATS_NEW: '', GPUIX_BACKGROUND: monitor ? '0' : '1', NODE_ENV: 'production', KOKO_FRAME_TIMES: '1', KOKO_FRAME_COSTS: '1', KOKO_STARTUP_TRACE: '1',
    KOKO_GPUIX_THREAD: 'linked', KOKO_WINDOW_SIZE: '1280x800',
  }, { stderr: chunk => {
    telemetry.stderr(chunk)
    if (/Rendered (more|fewer) hooks|change in the order of Hooks|Minified React error #(310|300)\b/.test(telemetry.raw.slice(-chunk.length - 80))) hookError = true
  } })
  await f.app.getByTestId('app-ready').waitFor({ timeoutMs: 20000 })
  console.log('shell ms', performance.now() - start, 'pid', f.pid)
  const painted = async (text: string) => {
    const deadline = performance.now() + 8000
    let polls = 0, maxPollMs = 0
    while (performance.now() < deadline) {
      const before = performance.now()
      const result = await f!.app.call('getPaintedText', {})
      maxPollMs = Math.max(maxPollMs, performance.now() - before)
      polls++
      if (result.text.join(' ').includes(text)) return { polls, maxPollMs }
      await Bun.sleep(16)
    }
    console.error('Marker timeout', { text, polls, maxPollMs })
    console.error('Last painted text', (await f!.app.call('getPaintedText', {})).text.join(' ').slice(-500))
    console.error('Recent renderer errors', telemetry.raw.split('\n').filter(line => /error|panic|warn/i.test(line)).slice(-5))
    throw Error('Missing painted marker ' + text)
  }
  await painted('Linked conversation')
  console.log('linked ms', performance.now() - start)
  for (const [, json] of telemetry.raw.matchAll(/\[koko-startup\] (\{.*\})/g)) {
    const { phase, at } = JSON.parse(json!)
    console.log('startup', phase, at - spawnAt)
  }
  const deadline = performance.now() + 8000
  while (!fixture.params.some(p => p.method === "events.subscribe" && p.params.thread_id === "linked")) {
    if (performance.now() > deadline) throw Error("No thread subscription")
    await Bun.sleep(16)
  }
  const dialog = f.app.getByTestId('whats-new')
  if (upgrade) await dialog.waitFor({ timeoutMs: 8000 })
  const rejectFixtureErrors = async () => {
    if (hookError) throw Error('React hook order changed during the transcript transition')
    if ((await f!.app.call('getPaintedText', {})).text.some(line => line.includes('Fixture rejects'))) {
      throw Error('Unexpected fixture error over the conversation. Discard this sample.')
    }
  }
  await rejectFixtureErrors()
  fixture.startStream()
  let message = 'First marker '
  fixture.stream(message)
  await painted('First marker')
  await rejectFixtureErrors()
  const usage = () => Bun.spawnSync(['powershell.exe', '-NoProfile', '-Command', 'Get-Process -Id ' + f!.pid + ' | Select-Object CPU,WS,PrivateMemorySize64,HandleCount | ConvertTo-Json -Compress']).stdout.toString().trim()
  if (process.platform === 'win32') console.log('before', usage())
  // Only explicitly requested runs may bring the scratch window forward.
  const win = monitor && process.platform === 'win32' ? await import('../native/win-input.ts') : null
  const window = win?.windowOf(win.findWindow(f.pid))
  const csv = join(tmpdir(), 'koko-display-' + Date.now() + '-' + f.pid + '.csv')
  const captureStart = performance.now()
  const capture = monitor && new Promise(resolve => {
    const child = spawn(monitor, ['--process_id', String(f!.pid), '--session_name', 'koko-' + f!.pid, '--timed', '6', '--terminate_after_timed', ...(focus ? ['--delay', '2'] : []), ...(gpu ? [] : ['--no_track_gpu']), '--no_console_stats', '--output_file', csv], { windowsHide: true, stdio: 'inherit' })
    child.once('error', resolve)
    child.once('exit', resolve)
  })
  if (focus && win && window) {
    if (!window.hwnd) throw Error('No scratch window')
    // Launch the recorder before taking focus. Never refocus mid-measurement.
    await Bun.sleep(1000)
    await win.ensureFront(window)
    await Bun.sleep(Math.max(0, captureStart + 2000 - performance.now()))
  }
  let foreground = window ? !!window.hwnd && window.foreground() : undefined
  const checkFocus = () => {
    if (foreground && window && !window.foreground()) {
      console.log('Lost focus after ms', performance.now() - captureStart)
      foreground = false
    }
  }
  const mark = telemetry.mark()
  const begin = performance.now()
  let maxSendDelayMs = 0
  for (let i = 0; i < 150; i++) {
    await Bun.sleep(Math.max(0, begin + i * 40 - performance.now()))
    maxSendDelayMs = Math.max(maxSendDelayMs, performance.now() - (begin + i * 40))
    checkFocus()
    const delta = ' **Step ' + i + '** with inline code. '
    message += delta
    fixture.stream(delta)
  }
  const last = performance.now()
  const tail = telemetry.mark()
  fixture.stream(' LastMarker')
  if (completeAtMarker) fixture.finishStream(message + ' LastMarker', Math.round(last - begin))
  const marker = await painted('LastMarker')
  const elapsed = performance.now() - begin
  const tailMs = performance.now() - last
  const { frames, work } = telemetry.result(mark)
  if (frames.count < 2 || work.renderMs.p95 == null) throw Error('Missing native frame telemetry')
  const visible = (await dialog.count()) > 0
  await rejectFixtureErrors()
  if (visible !== upgrade || (await Bun.file(prefs).json())[SEEN_KEY] !== desktopVersion()) {
    throw Error('Unexpected release dialog or version marker. Discard this sample.')
  }
  console.log('release dialog', visible)
  console.log({
    markerMode: completeAtMarker ? 'completed' : 'still streaming',
    elapsed, tailMs, marker, maxSendDelayMs, tailRenders: telemetry.costs.length - tail.costs,
    submissionsPerSecond: frames.count * 1000 / elapsed, frames, render: work.renderMs, layout: work.layoutMs,
  })
  if (capture) {
    if (await capture !== 0) throw Error('PresentMon capture failed')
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
    if (gpu) console.log('GPU overlap', JSON.stringify(presentationOverlap(columns, samples)))
    for (const key of ['MsBetweenPresents', 'MsInPresentAPI', 'MsRenderPresentLatency', 'MsUntilDisplayed', 'MsGPULatency', 'MsGPUTime', 'MsGPUBusy', 'MsGPUWait']) {
      const column = columns.indexOf(key)
      if (column < 0) continue
      const values = samples.map(row => Number(row[column])).filter(Number.isFinite)
      console.log(key, values.length, JSON.stringify(distribution(values)))
    }
    checkFocus()
    console.log({
      csv, displayIntervals: intervals.length, spanMs, foreground,
      presents: samples.length, modes: [...new Set(samples.map(row => row[columns.indexOf('PresentMode')]))],
      ...(foreground && spanMs >= 5500 ? { displayedFps: intervals.length * 1000 / spanMs } : { unverifiedDisplayChangesPerSecond: intervals.length * 1000 / spanMs }),
      displayMs: distribution(intervals), over33: intervals.filter(ms => ms > 33).length,
    })
  }
  if (process.platform === 'win32') console.log('after', usage())
  // Check the actual scroll extent after capture so input cannot affect frame timings.
  if (upgrade) {
    const links = releaseEntryFor(desktopVersion())?.links ?? []
    const done = await f.app.getByTestId('whats-new-done').bounds()
    if (links.length) {
      const box = await dialog.bounds()
      const lastLink = f.app.getByTestId('whats-new-link-' + (links.length - 1))
      await f.app.mouse.wheel({ x: box.x + box.width / 2, y: done.y - 48 }, 0, -box.height * links.length)
      const until = performance.now() + 4000
      for (;;) {
        const row = await lastLink.bounds()
        if (row.height > 0 && row.y >= box.y && row.y + row.height <= done.y) break
        if (performance.now() >= until) throw Error('Last release link is outside the scroll area')
        await f.app.clock.fastForward(32)
      }
      await f.app.call('focus', { elementId: (await lastLink.element()).id })
    }
    await f.app.call('keystrokes', { keys: 'escape' })
    const until = performance.now() + 4000
    while (await dialog.count()) {
      if (performance.now() >= until) throw Error('Escape did not dismiss the release dialog')
      await f.app.clock.fastForward(32)
    }
    console.log('upgrade interaction checks passed', links.length, 'links')
  }
  if (minutes) {
    if (!completeAtMarker) fixture.finishStream(message + ' LastMarker', Math.round(elapsed))
    const started = performance.now()
    let turns = 0
    for (let minute = 1; minute <= minutes; minute++) {
      while (performance.now() < started + minute * 60000) {
        const turnStart = performance.now()
        const marker = 'SoakEnd' + (++turns) + 'X'
        fixture.startStream()
        let text = ''
        for (let i = 0; i < 100; i++) {
          await Bun.sleep(Math.max(0, turnStart + i * 40 - performance.now()))
          const delta = ' **Step ' + i + '** with inline code. '
          text += delta
          fixture.stream(delta)
        }
        fixture.stream(marker)
        await painted(marker)
        fixture.finishStream(text + marker, Math.round(performance.now() - turnStart))
      }
      console.log('soak', turns, Math.round((performance.now() - started) / 1000), usage())
      await rejectFixtureErrors()
    }
    await f.app.getByTestId('app-ready').waitFor()
    for (let i = 1; i <= 3; i++) {
      await Bun.sleep(20000)
      console.log('idle seconds', i * 20, usage())
    }
    await rejectFixtureErrors()
  }
} finally {
  await f?.close()
  fixture.close()
}
