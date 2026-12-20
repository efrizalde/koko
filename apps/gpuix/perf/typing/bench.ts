/**
 * Native GPUIX typing responsiveness under synthetic streaming tool bursts.
 *
 * Launches the app strictly in the background against the in-memory PR/live
 * fixture (`src/pulls/verify.fixture.ts`, `liveRouting: true`), types through
 * the app's automation `keystrokes` RPC one character at a time, and times the
 * RPC acknowledgement and painted-text confirmation (`getPaintedText`).
 *
 * Scenarios:
 *   idle        linked-thread composer typing with no live events
 *   foreground  linked-thread typing while the selected thread streams tool output deltas
 *   background  a fresh draft composer typing while N synthetic worker threads
 *               stream tool output deltas on the daemon-wide subscription
 *   draft-idle  the same fresh draft composer with zero workers and no live events
 *               (opt-in; the default scenario list stays idle, foreground, background)
 *
 * Run:
 *   NAPI_RS_NATIVE_LIBRARY_PATH=<patched-addon> bun perf/typing/bench.ts
 *   bun perf/typing/bench.ts --scenarios=draft-idle --out=typing-draft-idle.json
 *   bun perf/typing/bench.ts --scenarios=foreground --rate=3500 --seconds=4 --out=typing.json
 */
import type { App } from '@gpuix/native/automation'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { actionFixture } from '../../src/pulls/verify.fixture.ts'
import { launchFixture } from '../../src/requests/harness.ts'
import { distribution } from '../bench/model.ts'
import { Telemetry } from '../bench/telemetry.ts'

type ScenarioName = 'idle' | 'foreground' | 'background' | 'draft-idle'
interface TelemetryMark { frames: number; costs: number; commits: number; paints: number }
interface RunningApp { app: App; pid: number; close(): Promise<void> }
interface EventPump { stop(): PumpStats }
type Distribution = { p50: number | null; p95: number | null; p99: number | null; max: number | null }
type Sample = Distribution & { count: number }
type ProcessSample = { atMs: number; cpuSeconds: number | null; workingSetMiB: number | null; privateMiB: number | null; peakWorkingSetMiB: number | null }
type PumpTarget = { threadId: string; turnId: string; toolId: string }
type PumpStats = { emitted: number; ticks: number; maxBatch: number; durationMs: number; achievedPerSecond: number; perTarget: Record<string, number> }
type LiveStats = { emitted: number; notifications: number; deliveries: number; grouped: number; sendFailures: number; droppedNoSubscriber: number }
type ProbeResult = { label: string; threadId: string; delta: { emitted: number; notifications: number; deliveries: number; grouped: number }; expected: { notifications: number; deliveries: number; grouped: number }; passed: boolean }
type NativeSummary = { frames: Distribution & { count: number; over16_7: number; over33: number } | null; renderMs: Distribution | null; layoutMs: Distribution | null }
type Config = {
  entry: string
  scenarios: ScenarioName[]
  rate: number
  workers: number
  streamSeconds: number
  keys: number
  keyIntervalMs: number
  paintPollMs: number
  paintTimeoutMs: number
  settleMs: number
}
interface ScenarioResult {
  scenario: ScenarioName
  ok: boolean
  failures: string[]
  durationMs: number
  readiness: {
    launchCallMs: number | null
    appReadyMs: number | null
    contentReadyMs: number | null
    subscriptionsMs: number | null
    warmupMs: number | null
  }
  input: {
    kind: string
    marker: string
    keysOffered: number
    keysAccepted: number
    keysPainted: number
    keyIntervalMs: number
    typingMs: number | null
    keysPerSecond: number | null
    rpcMs: Sample
    paintedMs: Sample
    pollIntervalMs: number
    paintPolls: { total: number; maxPerKey: number }
  }
  protocol: {
    subscriptions: { id: string; threadId: string | null; includeToolOutput: boolean | null; sharedLiveToolOutputDeltas: boolean | null }[]
    probes: ProbeResult[]
  }
  stream: {
    requestedEventsPerSecond: number
    achievedEventsPerSecond: number | null
    durationMs: number | null
    emittedEvents: number | null
    eventCounts: Record<string, number>
    notifications: number | null
    deliveries: number | null
    groupedFrames: number | null
    sendFailures: number | null
    droppedNoSubscriber: number | null
    workers: number
    pump: { ticks: number; maxBatch: number; perTarget: Record<string, number> } | null
  } | null
  native: NativeSummary
  resources: {
    before: ProcessSample | null
    after: ProcessSample | null
    cpuPercent: number | null
    workingSetMiB: number | null
    privateMiB: number | null
    peakWorkingSetMiB: number | null
  }
}

const DEFAULT_SCENARIOS: readonly ScenarioName[] = ['idle', 'foreground', 'background']
const SCENARIO_NAMES: readonly ScenarioName[] = [...DEFAULT_SCENARIOS, 'draft-idle']
const isScenario = (value: string): value is ScenarioName => SCENARIO_NAMES.some(name => name === value)
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)
const formatDistribution = (value: Distribution | null | undefined) => value?.p50 == null
  ? 'n/a'
  : `p50 ${value.p50.toFixed(1)} / p95 ${value.p95!.toFixed(1)} / p99 ${value.p99!.toFixed(1)} / max ${value.max!.toFixed(1)} ms`

function parseArgs(argv: string[]) {
  const values = new Map<string, string>()
  for (const item of argv) {
    if (!item.startsWith('--')) throw Error(`Unexpected argument ${item}; use --name=value`)
    const at = item.indexOf('=')
    if (at < 0) values.set(item, 'true')
    else values.set(item.slice(0, at), item.slice(at + 1))
  }
  return values
}

function numericArg(values: Map<string, string>, name: string, fallback: number, min: number, max: number) {
  const raw = values.get(`--${name}`)
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < min || value > max) throw Error(`Expected --${name} between ${min} and ${max}, got ${raw}`)
  return value
}

function parseConfig(): { config: Config; out: string | null; json: boolean } {
  const values = parseArgs(process.argv.slice(2))
  const scenarioText = values.get('--scenarios') ?? DEFAULT_SCENARIOS.join(',')
  const scenarios: ScenarioName[] = []
  for (const part of scenarioText.split(',').map(item => item.trim()).filter(Boolean)) {
    if (!isScenario(part)) throw Error(`Unknown scenario ${part}; expected one of ${SCENARIO_NAMES.join(', ')}`)
    if (!scenarios.includes(part)) scenarios.push(part)
  }
  if (!scenarios.length) throw Error('Expected at least one scenario')
  const entry = resolve(values.get('--entry') ?? process.env.KOKO_TYPING_ENTRY ?? join(import.meta.dir, '../../src/main.tsx'))
  const config: Config = {
    entry,
    scenarios,
    rate: Math.round(numericArg(values, 'rate', 3500, 1, 100_000)),
    workers: Math.round(numericArg(values, 'workers', 8, 1, 64)),
    streamSeconds: numericArg(values, 'seconds', 4, 0.5, 60),
    keys: Math.round(numericArg(values, 'keys', 40, 1, 240)),
    keyIntervalMs: numericArg(values, 'key-interval', 60, 0, 5000),
    paintPollMs: numericArg(values, 'paint-poll', 8, 1, 1000),
    paintTimeoutMs: numericArg(values, 'paint-timeout', 10_000, 100, 120_000),
    settleMs: numericArg(values, 'settle', 400, 0, 10_000),
  }
  return { config, out: values.get('--out') ?? null, json: values.get('--json') === 'true' }
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}
function bytesToMiB(value: unknown): number | null {
  const bytes = finiteNumber(value)
  return bytes == null ? null : bytes / (1024 * 1024)
}
function parseCpuTime(raw: string | undefined): number | null {
  if (!raw) return null
  const pieces = raw.split(':').map(Number)
  if (!pieces.length || pieces.some(value => !Number.isFinite(value))) return null
  return pieces.reduce((total, value) => total * 60 + value, 0)
}

/** OS-level process sample; Windows uses PowerShell, other platforms fall back to ps. */
function sampleProcess(pid: number): ProcessSample | null {
  if (process.platform === 'win32') {
    const script = `Get-Process -Id ${pid} | Select-Object CPU,WorkingSet64,PrivateMemorySize64,PeakWorkingSet64 | ConvertTo-Json -Compress`
    try {
      const result = Bun.spawnSync(['powershell.exe', '-NoProfile', '-Command', script], { windowsHide: true, stdout: 'pipe', stderr: 'ignore' })
      const atMs = performance.now()
      if (result.exitCode !== 0) return null
      const text = result.stdout.toString().trim()
      if (!text) return null
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
      return {
        atMs,
        cpuSeconds: finiteNumber('CPU' in parsed ? parsed.CPU : undefined),
        workingSetMiB: bytesToMiB('WorkingSet64' in parsed ? parsed.WorkingSet64 : undefined),
        privateMiB: bytesToMiB('PrivateMemorySize64' in parsed ? parsed.PrivateMemorySize64 : undefined),
        peakWorkingSetMiB: bytesToMiB('PeakWorkingSet64' in parsed ? parsed.PeakWorkingSet64 : undefined),
      }
    } catch {
      return null
    }
  }
  try {
    const result = Bun.spawnSync(['ps', '-o', 'time=,rss=', '-p', String(pid)], { stdout: 'pipe', stderr: 'ignore' })
    const atMs = performance.now()
    if (result.exitCode !== 0) return null
    const parts = result.stdout.toString().trim().split(/\s+/)
    const rssKiB = Number(parts[1])
    return {
      atMs,
      cpuSeconds: parseCpuTime(parts[0]),
      workingSetMiB: Number.isFinite(rssKiB) ? rssKiB / 1024 : null,
      privateMiB: null,
      peakWorkingSetMiB: null,
    }
  } catch {
    return null
  }
}

async function untilValue<T>(check: () => Promise<T | null | undefined | false>, what: string, timeoutMs: number): Promise<T> {
  const deadline = performance.now() + timeoutMs
  let lastError: unknown
  for (;;) {
    try {
      const value = await check()
      if (value) return value
      lastError = undefined
    } catch (error) {
      lastError = error
    }
    if (performance.now() >= deadline) {
      throw Error(`Timed out waiting for ${what}${lastError ? `: ${errorMessage(lastError)}` : ''}`)
    }
    await Bun.sleep(16)
  }
}

async function readPainted(app: App): Promise<string> {
  const result = await app.call('getPaintedText', {})
  return result.text.join(' ').replace(/\s+/g, ' ').trim()
}

async function readComposerValue(app: App): Promise<string> {
  const { text } = await app.call('getPaintedText', {})
  // The Windows automation tree omits textarea values. Match the raw painted
  // run so a separator between unrelated labels cannot count as a typed space.
  if (text.some(span => span.includes('Fixture rejects'))) throw Error('Fixture rejected an RPC')
  return text.find(span => span.startsWith('tbench')) ?? ''
}

async function waitForPainted(app: App, text: string, timeoutMs: number) {
  const started = performance.now()
  for (;;) {
    const painted = await readPainted(app)
    if (painted.includes(text)) return performance.now() - started
    if (performance.now() - started >= timeoutMs) {
      throw Error(`Timed out waiting for painted ${JSON.stringify(text)}; painted tail: ${painted.slice(-240)}`)
    }
    await Bun.sleep(16)
  }
}

function startEventPump(options: { emitEvent: (threadId: string, payload: object) => void; targets: PumpTarget[]; rate: number }): EventPump {
  const { emitEvent, targets, rate } = options
  const start = performance.now()
  let emitted = 0
  let ticks = 0
  let maxBatch = 0
  let stopped = false
  const perTarget: Record<string, number> = {}
  for (const target of targets) perTarget[target.threadId] = 0
  const tick = () => {
    if (stopped || !targets.length) return
    const elapsedMs = Math.max(0, performance.now() - start)
    const due = Math.floor(elapsedMs / 1000 * rate)
    const batch = due - emitted
    if (batch <= 0) return
    ticks++
    if (batch > maxBatch) maxBatch = batch
    for (let i = 0; i < batch; i++) {
      const n = emitted + i
      const target = targets[n % targets.length]!
      emitEvent(target.threadId, {
        kind: 'tool_call_output_delta',
        turn_id: target.turnId,
        tool_call_id: target.toolId,
        delta: `row ${n}\n`,
      })
      perTarget[target.threadId] = (perTarget[target.threadId] ?? 0) + 1
    }
    emitted += batch
  }
  const timer = setInterval(tick, 4)
  return {
    stop: (): PumpStats => {
      if (!stopped) tick()
      stopped = true
      clearInterval(timer)
      const stopAt = performance.now()
      const durationMs = Math.max(1, stopAt - start)
      return { emitted, ticks, maxBatch, durationMs, achievedPerSecond: emitted * 1000 / durationMs, perTarget }
    },
  }
}

async function runScenario(name: ScenarioName, config: Config): Promise<ScenarioResult> {
  const scenarioStart = performance.now()
  const failures: string[] = []
  const freshDraft = name === 'background' || name === 'draft-idle'
  const streams = name === 'foreground' || name === 'background'
  const workerCount = name === 'background' ? config.workers : 0
  const fixture = actionFixture({ workers: workerCount, liveRouting: true })
  if (fixture.workers.length !== workerCount) failures.push(`Fixture worker list mismatch: expected ${workerCount}, got ${fixture.workers.length}`)
  if (new Set(fixture.workers).size !== fixture.workers.length) failures.push('Fixture worker ids are not unique')
  if (name === 'background' && workerCount < 1) failures.push('Background scenario requires at least one worker')
  const telemetry = new Telemetry()
  let hookError = false
  let f: RunningApp | undefined
  let pump: EventPump | null = null
  let pumpStopped = false
  const streamState: { pumpStats: PumpStats | null; durationMs: number | null; live: LiveStats | null } = { pumpStats: null, durationMs: null, live: null }
  let streamStartedAt: number | null = null
  let procBefore: ProcessSample | null = null
  let procAfter: ProcessSample | null = null
  let nativeSummary: NativeSummary = { frames: null, renderMs: null, layoutMs: null }
  let activeMark: TelemetryMark | null = null
  const rpcSamples: number[] = []
  const paintedSamples: number[] = []
  const eventCounts: Record<string, number> = {}
  const probes: ProbeResult[] = []
  const subscriptions: { id: string; threadId: string | null; includeToolOutput: boolean | null; sharedLiveToolOutputDeltas: boolean | null }[] = []
  const readiness: { launchCallMs: number | null; appReadyMs: number | null; contentReadyMs: number | null; subscriptionsMs: number | null; warmupMs: number | null } = { launchCallMs: null, appReadyMs: null, contentReadyMs: null, subscriptionsMs: null, warmupMs: null }
  const keyPolls = { total: 0, maxPerKey: 0 }
  let keysAccepted = 0
  let keysPainted = 0
  let typingMs: number | null = null
  let keyChars: string[] = []
  let composerId: number | null = null
  const marker = 'tbench '
  let activeApp: App | null = null

  const checkHealthy = async (phase: string) => {
    if (hookError) failures.push(`React hook-order error during ${phase}`)
    if (!activeApp) return
    const text = await readPainted(activeApp)
    if (text.includes('Fixture rejects')) failures.push(`Fixture rejected an RPC during ${phase}`)
  }
  const stopStream = () => {
    if (pumpStopped) return
    pumpStopped = true
    if (pump) {
      streamState.pumpStats = pump.stop()
      streamState.durationMs = performance.now() - (streamStartedAt ?? performance.now())
      streamState.live = fixture.liveStats()
    }
  }
  const emitCounted = (threadId: string, payload: object) => {
    const kind = 'kind' in payload && typeof payload.kind === 'string' ? payload.kind : 'unknown'
    eventCounts[kind] = (eventCounts[kind] ?? 0) + 1
    fixture.emitEvent(threadId, payload)
  }

  try {
    try {
      const launchAt = performance.now()
      f = await launchFixture(config.entry, {
        ...fixture.env,
        KOKO_WHATS_NEW: '',
        GPUIX_BACKGROUND: '1',
        NODE_ENV: 'production',
        KOKO_FRAME_TIMES: '1',
        KOKO_FRAME_COSTS: '1',
        KOKO_STARTUP_TRACE: '1',
        KOKO_GPUIX_THREAD: freshDraft ? '' : fixture.threadId,
        KOKO_WINDOW_SIZE: process.env.KOKO_TYPING_SIZE ?? '1280x800',
      }, {
        stderr: chunk => {
          telemetry.stderr(chunk)
          if (/Rendered (more|fewer) hooks|change in the order of Hooks|Minified React error #(310|300)\b/.test(telemetry.raw.slice(-chunk.length - 80))) hookError = true
        },
      })
      const launchCallAt = performance.now()
      readiness.launchCallMs = launchCallAt - launchAt
      activeApp = f.app
      const app = f.app
      const pid = f.pid
      await app.getByTestId('app-ready').waitFor({ timeoutMs: 45_000 })
      readiness.appReadyMs = performance.now() - launchAt
      await app.getByTestId('composer').waitFor({ timeoutMs: 20_000 })
      if (freshDraft) await waitForPainted(app, 'Type / for commands', 20_000)
      else await waitForPainted(app, 'Linked conversation', 20_000)
      readiness.contentReadyMs = performance.now() - launchAt

      const observed = await untilValue(async () => {
        const list = fixture.subscriptions()
        const hasGlobal = list.some(item => item.threadId === undefined)
        const hasThread = list.some(item => item.threadId === fixture.threadId)
        if (!hasGlobal) return null
        if (!freshDraft && !hasThread) return null
        return list
      }, 'expected events.subscribe subscriptions', 20_000)
      readiness.subscriptionsMs = performance.now() - launchAt
      for (const item of observed) {
        subscriptions.push({
          id: item.id,
          threadId: item.threadId ?? null,
          includeToolOutput: item.includeToolOutput ?? null,
          sharedLiveToolOutputDeltas: item.sharedLiveToolOutputDeltas ?? null,
        })
      }
      const globalSubCount = observed.filter(item => item.threadId === undefined).length
      const threadSubCount = observed.filter(item => item.threadId === fixture.threadId).length
      if (freshDraft) {
        if (globalSubCount !== 1) failures.push(`Expected one daemon-wide subscription, saw ${globalSubCount}`)
        if (threadSubCount > 0) failures.push('Fresh draft scenario unexpectedly opened a thread subscription')
      } else {
        if (globalSubCount !== 1) failures.push(`Expected one daemon-wide subscription, saw ${globalSubCount}`)
        if (threadSubCount !== 1) failures.push(`Expected one linked-thread subscription, saw ${threadSubCount}`)
      }
      if ((await app.getByTestId('whats-new').count()) > 0) failures.push('Release dialog appeared at launch')
      await Bun.sleep(config.settleMs)
      await checkHealthy('readiness')

      if (freshDraft) {
        const draft = await app.getByTestId('draft').bounds()
        const field = await app.getByTestId('composer').bounds()
        console.log('[typing] draft geometry', JSON.stringify({ draft, field }))
        if (field.width <= 0 || field.height <= 0 || field.x < draft.x - 1 || field.y < draft.y - 1 ||
            field.x + field.width > draft.x + draft.width + 1 || field.y + field.height > draft.y + draft.height + 1) {
          throw Error('Composer is empty or extends outside the draft viewport')
        }
      }
      const composer = await app.getByTestId('composer').element()
      composerId = composer.id
      await app.call('focus', { elementId: composerId })
      const warmupStart = performance.now()
      const warmupText = 'tbench '
      await app.call('keystrokes', { elementId: composerId, keys: 't b e n c h space' })
      let warmupValue: string | null = null
      try {
        await untilValue(async () => {
          warmupValue = await readComposerValue(app)
          return warmupValue === warmupText
        }, `warmup ${JSON.stringify(warmupText)} painted with exact composer value`, 10_000)
      } catch (error) {
        throw Error(`${errorMessage(error)}; last composer value ${JSON.stringify(warmupValue)}`)
      }
      readiness.warmupMs = performance.now() - warmupStart

      const probe = async (threadId: string, label: string): Promise<ProbeResult> => {
        const targets = observed.filter(item => item.threadId === undefined || item.threadId === threadId)
        const groupable = targets.length >= 2
          && targets.every(item => item.sharedLiveToolOutputDeltas === true)
          && targets.every(item => item.includeToolOutput === targets[0]?.includeToolOutput)
        const expected = { notifications: groupable ? 1 : targets.length, deliveries: targets.length, grouped: groupable ? 1 : 0 }
        const before = fixture.liveStats()
        fixture.emitEvent(threadId, { kind: 'tool_call_output_delta', turn_id: 'probe-turn', tool_call_id: 'probe-tool', delta: 'probe\n' })
        const after = fixture.liveStats()
        const delta = {
          emitted: after.emitted - before.emitted,
          notifications: after.notifications - before.notifications,
          deliveries: after.deliveries - before.deliveries,
          grouped: after.grouped - before.grouped,
        }
        const passed = delta.emitted === 1 && delta.notifications === expected.notifications && delta.deliveries === expected.deliveries && delta.grouped === expected.grouped
        if (!passed) failures.push(`${label} routing mismatch: expected ${JSON.stringify(expected)}, got ${JSON.stringify(delta)}`)
        return { label, threadId, delta, expected, passed }
      }
      if (streams) {
        if (name === 'foreground') {
          probes.push(await probe(fixture.threadId, 'linked-thread delta'))
          probes.push(await probe('other-thread', 'unrelated-thread delta'))
        } else {
          const workerId = fixture.workers[0]
          if (!workerId) failures.push('No background worker ids in fixture')
          else probes.push(await probe(workerId, 'background-worker delta'))
          probes.push(await probe('other-thread', 'unrelated-thread delta'))
        }
      }

      if (streams) {
        const targets: PumpTarget[] = name === 'foreground'
          ? [{ threadId: fixture.threadId, turnId: 'typing-turn', toolId: 'typing-tool-1' }]
          : fixture.workers.map((id, index) => ({ threadId: id, turnId: `worker-turn-${index + 1}`, toolId: `worker-tool-${index + 1}` }))
        fixture.resetLiveStats()
        for (const target of targets) {
          emitCounted(target.threadId, {
            kind: 'turn_started',
            turn_id: target.turnId,
            message_id: `${target.turnId}-user`,
            message: { parts: [{ type: 'text', text: name === 'foreground' ? 'Stream tool output while I type.' : 'Background worker task.' }] },
          })
          emitCounted(target.threadId, {
            kind: 'tool_call_started',
            turn_id: target.turnId,
            call: { id: target.toolId, name: 'Bash', input: { command: 'stream-output' } },
            origin: { kind: 'root' },
          })
        }
        await Bun.sleep(200)
        procBefore = sampleProcess(pid)
        activeMark = telemetry.mark()
        streamStartedAt = performance.now()
        pump = startEventPump({ emitEvent: emitCounted, targets, rate: config.rate })
        await Bun.sleep(300)
      } else {
        procBefore = sampleProcess(pid)
        activeMark = telemetry.mark()
      }

      const phrase = 'the quick brown fox jumps over the lazy dog while background workers stream tool output and the composer keeps accepting keys '
      keyChars = Array.from({ length: config.keys }, (_, index) => phrase[index % phrase.length]!)
      if (keyChars.at(-1) === ' ') keyChars[keyChars.length - 1] = 'x'
      if (!keyChars.every(ch => ch === ' ' || /^[a-z]$/.test(ch))) throw Error('Typing phrase produced an unsupported key')
      const expectedFull = marker + keyChars.join('')
      const typingStart = performance.now()
      let expected = marker
      for (let index = 0; index < keyChars.length; index++) {
        const due = typingStart + index * config.keyIntervalMs
        const wait = due - performance.now()
        if (wait > 0) await Bun.sleep(wait)
        const ch = keyChars[index]!
        expected += ch
        const key = ch === ' ' ? 'space' : ch
        const offeredAt = performance.now()
        try {
          await app.call('keystrokes', { elementId: composerId, keys: key })
          keysAccepted++
          rpcSamples.push(performance.now() - offeredAt)
        } catch (error) {
          failures.push(`keystroke ${index} (${JSON.stringify(ch)}) RPC failed: ${errorMessage(error)}`)
          break
        }
        let confirmedAt: number | null = null
        let polls = 0
        let stopped = false
        const deadline = offeredAt + config.paintTimeoutMs
        while (performance.now() < deadline) {
          polls++
          let text: string
          try {
            text = await readComposerValue(app)
          } catch (error) {
            failures.push(`painted read after keystroke ${index} failed: ${errorMessage(error)}`)
            stopped = true
            break
          }
          if (text === expected) {
            confirmedAt = performance.now()
            break
          }
          await Bun.sleep(config.paintPollMs)
        }
        keyPolls.total += polls
        keyPolls.maxPerKey = Math.max(keyPolls.maxPerKey, polls)
        if (confirmedAt === null) {
          if (!stopped) failures.push(`keystroke ${index} (${JSON.stringify(ch)}) not confirmed in painted text within ${config.paintTimeoutMs}ms`)
          break
        }
        keysPainted++
        paintedSamples.push(confirmedAt - offeredAt)
      }
      const typingEnd = performance.now()
      typingMs = typingEnd - typingStart
      try {
        const finalComposerValue = await readComposerValue(app)
        if (finalComposerValue !== expectedFull) {
          failures.push(`Composer value mismatch after typing: expected ${JSON.stringify(expectedFull)}, got ${JSON.stringify(finalComposerValue)}`)
        }
      } catch (error) {
        failures.push(`Final composer value read failed: ${errorMessage(error)}`)
      }

      if (streams) {
        const streamEndAt = (streamStartedAt ?? typingStart) + config.streamSeconds * 1000
        const remaining = streamEndAt - performance.now()
        if (remaining > 0) await Bun.sleep(remaining)
      }
      stopStream()
      if (activeMark) {
        const measured = telemetry.result(activeMark)
        nativeSummary = {
          frames: { ...measured.frames },
          renderMs: measured.work.renderMs,
          layoutMs: measured.work.layoutMs,
        }
      }
      procAfter = sampleProcess(pid)

      if (streams) {
        if (!streamState.pumpStats) failures.push('Streaming scenario produced no pump stats')
        if (!streamState.live) failures.push('Streaming scenario produced no fixture live stats')
        else {
          if (streamState.live.emitted !== Object.values(eventCounts).reduce((sum, count) => sum + count, 0)) {
            failures.push(`Fixture event count mismatch: liveStats=${streamState.live.emitted}, counted=${Object.values(eventCounts).reduce((sum, count) => sum + count, 0)}`)
          }
          if (streamState.live.emitted === 0) failures.push('Streaming scenario emitted no events')
          if (streamState.live.sendFailures > 0) failures.push(`Live frame send failures: ${streamState.live.sendFailures}`)
          if (streamState.live.droppedNoSubscriber > 0) failures.push(`Unrouted live events: ${streamState.live.droppedNoSubscriber}`)
          if (streamState.live.notifications === 0) failures.push('Streaming scenario delivered no live notifications')
        }
      } else {
        const live = fixture.liveStats()
        if (live.emitted !== 0 || live.notifications !== 0 || live.deliveries !== 0 || live.grouped !== 0 || live.sendFailures !== 0 || live.droppedNoSubscriber !== 0) {
          failures.push(`No-stream scenario ${name} unexpectedly had fixture live traffic: ${JSON.stringify(live)}`)
        }
      }

      if (streams) {
        const targets: PumpTarget[] = name === 'foreground'
          ? [{ threadId: fixture.threadId, turnId: 'typing-turn', toolId: 'typing-tool-1' }]
          : fixture.workers.map((id, index) => ({ threadId: id, turnId: `worker-turn-${index + 1}`, toolId: `worker-tool-${index + 1}` }))
        for (const target of targets) {
          fixture.emitEvent(target.threadId, { kind: 'tool_call_completed', turn_id: target.turnId, tool_call_id: target.toolId, output: 'done', output_omitted: false, stream_recoverable: true, is_error: false })
          fixture.emitEvent(target.threadId, { kind: 'turn_completed', turn_id: target.turnId, stop_reason: 'completed', duration_ms: Math.round(streamState.durationMs ?? 0), terminal_message_id: null })
        }
        await Bun.sleep(100)
      }
      await checkHealthy('scenario end')
      if ((await app.getByTestId('whats-new').count()) > 0) failures.push('Release dialog present at scenario end')
      if (freshDraft && fixture.subscriptions().some(item => item.threadId === fixture.threadId)) failures.push('Fresh draft scenario opened a thread subscription during typing')
      if (keysPainted !== keyChars.length && failures.length === 0) failures.push(`Painted ${keysPainted}/${keyChars.length} keys`)
    } catch (error) {
      failures.push(`scenario failed: ${errorMessage(error)}`)
    }
  } finally {
    try { stopStream() } catch (error) { failures.push(`stream cleanup failed: ${errorMessage(error)}`) }
    if (f) {
      try { await f.close() } catch (error) { failures.push(`app close failed: ${errorMessage(error)}`) }
    }
    try { fixture.close() } catch (error) { failures.push(`fixture close failed: ${errorMessage(error)}`) }
  }

  let cpuPercent: number | null = null
  if (procBefore && procAfter && procBefore.cpuSeconds != null && procAfter.cpuSeconds != null && procAfter.atMs > procBefore.atMs) {
    cpuPercent = (procAfter.cpuSeconds - procBefore.cpuSeconds) / ((procAfter.atMs - procBefore.atMs) / 1000) * 100
  }
  const result: ScenarioResult = {
    scenario: name,
    ok: failures.length === 0,
    failures,
    durationMs: performance.now() - scenarioStart,
    readiness,
    input: {
      kind: 'synthetic app RPC keystrokes (one character per call); not OS keyboard input',
      marker,
      keysOffered: keyChars.length,
      keysAccepted,
      keysPainted,
      keyIntervalMs: config.keyIntervalMs,
      typingMs,
      keysPerSecond: typingMs && typingMs > 0 ? keyChars.length * 1000 / typingMs : null,
      rpcMs: { ...distribution(rpcSamples), count: rpcSamples.length },
      paintedMs: { ...distribution(paintedSamples), count: paintedSamples.length },
      pollIntervalMs: config.paintPollMs,
      paintPolls: keyPolls,
    },
    protocol: { subscriptions, probes },
    stream: streams ? {
      requestedEventsPerSecond: config.rate,
      achievedEventsPerSecond: streamState.pumpStats?.achievedPerSecond ?? null,
      durationMs: streamState.durationMs,
      emittedEvents: streamState.live?.emitted ?? null,
      eventCounts: { ...eventCounts },
      notifications: streamState.live?.notifications ?? null,
      deliveries: streamState.live?.deliveries ?? null,
      groupedFrames: streamState.live?.grouped ?? null,
      sendFailures: streamState.live?.sendFailures ?? null,
      droppedNoSubscriber: streamState.live?.droppedNoSubscriber ?? null,
      workers: name === 'background' ? fixture.workers.length : 0,
      pump: streamState.pumpStats ? { ticks: streamState.pumpStats.ticks, maxBatch: streamState.pumpStats.maxBatch, perTarget: streamState.pumpStats.perTarget } : null,
    } : null,
    native: nativeSummary,
    resources: {
      before: procBefore,
      after: procAfter,
      cpuPercent,
      workingSetMiB: procAfter?.workingSetMiB ?? null,
      privateMiB: procAfter?.privateMiB ?? null,
      peakWorkingSetMiB: procAfter?.peakWorkingSetMiB ?? null,
    },
  }
  return result
}

function printSummary(result: ScenarioResult) {
  const status = result.ok ? 'ok' : `FAILED (${result.failures.length})`
  console.log(`${result.scenario}: ${status} | keys ${result.input.keysPainted}/${result.input.keysOffered} accepted ${result.input.keysAccepted} in ${result.input.typingMs?.toFixed(0) ?? 'n/a'} ms | rpc ${formatDistribution(result.input.rpcMs)} | painted ${formatDistribution(result.input.paintedMs)}`)
  if (result.stream) {
    const stream = result.stream
    console.log(`  stream: ${stream.achievedEventsPerSecond?.toFixed(0) ?? 'n/a'}/${stream.requestedEventsPerSecond} events/s, emitted ${stream.emittedEvents ?? 'n/a'}, notifications ${stream.notifications ?? 'n/a'}, deliveries ${stream.deliveries ?? 'n/a'}, grouped ${stream.groupedFrames ?? 'n/a'}, workers ${stream.workers}, sendFailures ${stream.sendFailures ?? 'n/a'}`)
  }
  const frames = result.native.frames
  console.log(`  native: submissions ${frames?.count ?? 0}, intervals ${formatDistribution(frames)}, render ${formatDistribution(result.native.renderMs)}, layout ${formatDistribution(result.native.layoutMs)}`)
  console.log(`  resources: cpu ${result.resources.cpuPercent == null ? 'n/a' : `${result.resources.cpuPercent.toFixed(1)}%`}, ws ${result.resources.workingSetMiB?.toFixed(1) ?? 'n/a'} MiB, private ${result.resources.privateMiB?.toFixed(1) ?? 'n/a'} MiB, peak ws ${result.resources.peakWorkingSetMiB?.toFixed(1) ?? 'n/a'} MiB`)
  for (const failure of result.failures) console.log(`  failure: ${failure}`)
}

async function main() {
  const { config, out, json } = parseConfig()
  const results: ScenarioResult[] = []
  for (const scenario of config.scenarios) {
    console.error(`[typing] running ${scenario}...`)
    const result = await runScenario(scenario, config)
    results.push(result)
    printSummary(result)
  }
  const report = {
    harness: 'apps/gpuix/perf/typing/bench.ts',
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    bun: Bun.version,
    configuration: {
      entry: config.entry,
      scenarios: config.scenarios,
      requestedEventsPerSecond: config.rate,
      backgroundWorkers: config.workers,
      streamSeconds: config.streamSeconds,
      keys: config.keys,
      keyIntervalMs: config.keyIntervalMs,
      paintPollMs: config.paintPollMs,
      settleMs: config.settleMs,
      windowSize: '1280x800',
      background: true,
      nativeAddon: process.env.NAPI_RS_NATIVE_LIBRARY_PATH ?? null,
    },
    notes: [
      'Synthetic input only: automation keystrokes RPC, one character per call, at least keyIntervalMs apart. Each key requires painted-text confirmation, and the final painted composer text must equal the whole typed string including spaces. No OS keyboard events, clipboard, or display changes. Not physical key-to-photon latency.',
      'Scenarios: idle and foreground open the linked thread; background and draft-idle open a fresh draft. draft-idle uses zero workers and emits no live events, separating fresh-draft layout from stream load. Default scenarios remain idle, foreground, background.',
      'A run fails on rejected RPCs, routing or grouping mismatches, a composer value mismatch (including whitespace), send failures, unrouted events, missing notifications, or unexpected live traffic in no-stream scenarios.',
      'Streaming events are emitted by the in-process mock daemon over a local WebSocket at a requested total rate; achievedEventsPerSecond is measured from actual emitted events and elapsed time.',
      'Native submissions/intervals come from KOKO_FRAME_TIMES ([koko-submit] stderr) and costs from KOKO_FRAME_COSTS; they are CPU scene submissions, not display FPS.',
      'CPU percent is the app process CPU delta divided by elapsed time between two OS process samples; memory is the after-sample working set/private bytes. Shared-machine load makes these smoke measurements.',
      'The fixture uses daemon-accurate subscription filtering and groups live tool_call_output_delta frames for opted-in overlapping subscriptions with matching payload settings.',
    ],
    ok: results.every(result => result.ok),
    scenarios: results,
  }
  if (json) console.log(JSON.stringify(report, null, 2))
  if (out) {
    const target = resolve(out)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, JSON.stringify(report, null, 2))
    console.error(`[typing] wrote ${target}`)
  }
  if (!report.ok) process.exitCode = 1
}

await main()
