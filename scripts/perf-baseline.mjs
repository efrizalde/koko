#!/usr/bin/env node
// Reproducible performance baseline runner.
//
// One report shape for every condition (local desktop, a phone reaching the
// daemon, a tailnet endpoint, CI): environment and fixture provenance, raw
// samples, percentile summaries, and optional regression thresholds. The
// runner measures only what it actually ran. Simulated agents are labelled
// simulated and kept separate from the application process, a TCP connect
// time is labelled connect latency (not a full RPC), and the synthetic
// transcript page is an in-process proxy (not a rendered UI open). Physical
// device, packaged-app, and long-duration numbers still have to come from
// runs on that hardware; see apps/gpuix/perf/baselines/README.md.
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const round = (value, places = 3) => {
  if (!Number.isFinite(value)) return null
  const factor = 10 ** places
  return Math.round(value * factor) / factor
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return null
  const rank = Math.ceil(fraction * sorted.length)
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]
}

// Nearest-rank percentiles: with few repetitions an interpolated tail would
// invent precision the samples do not carry. Variance is reported alongside
// so a threshold is never read without its spread.
export function summarize(samples) {
  const values = samples.filter(Number.isFinite)
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  const variance =
    values.length > 1
      ? values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1)
      : 0
  const stdev = Math.sqrt(variance)
  return {
    count: values.length,
    min: round(sorted[0]),
    median: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    p99: round(percentile(sorted, 0.99)),
    max: round(sorted[sorted.length - 1]),
    mean: round(mean),
    stdev: round(stdev),
    cv_percent: mean === 0 ? null : round((stdev / Math.abs(mean)) * 100, 2),
  }
}

// Thresholds: { "<workload>": { "median_max": n, "p95_max": n, "max_max": n } }
// A workload named in thresholds but absent from the report is a violation:
// silently passing because a measurement stopped running is how a baseline
// suite rots.
const THRESHOLD_CHECKS = [
  ['median_max', 'median'],
  ['p95_max', 'p95'],
  ['max_max', 'max'],
]

// A typo'd key, a string limit, an empty file, or a non-object file must fail
// loudly. Any of those otherwise reads as "no violations" and the gate passes
// on nothing.
export function validateThresholds(thresholds) {
  if (thresholds == null || typeof thresholds !== 'object' || Array.isArray(thresholds)) {
    throw new Error('thresholds must be an object mapping workload names to limits')
  }
  if (Object.keys(thresholds).length === 0) throw new Error('thresholds set no limits')
  for (const [name, limits] of Object.entries(thresholds)) {
    if (limits == null || typeof limits !== 'object' || Array.isArray(limits)) {
      throw new Error(`thresholds for ${name} must be an object of limits`)
    }
    const keys = Object.keys(limits)
    if (keys.length === 0) throw new Error(`thresholds for ${name} set no limits`)
    for (const key of keys) {
      if (!THRESHOLD_CHECKS.some(([check]) => check === key)) {
        throw new Error(`unknown threshold ${key} for ${name}; use median_max, p95_max, or max_max`)
      }
      if (!Number.isFinite(limits[key]) || limits[key] < 0) {
        throw new Error(`threshold ${key} for ${name} must be a non-negative number`)
      }
    }
  }
  return thresholds
}

export function evaluateThresholds(workloads, thresholds) {
  // No thresholds at all is a plain report run. An explicitly empty set is a
  // gate that checks nothing, so validateThresholds rejects it.
  if (thresholds == null) return []
  validateThresholds(thresholds)
  const violations = []
  for (const [name, limits] of Object.entries(thresholds)) {
    const summary = workloads?.[name]?.summary
    if (!summary) {
      violations.push({ workload: name, check: 'present', limit: null, actual: null })
      continue
    }
    for (const [key, field] of THRESHOLD_CHECKS) {
      if (limits[key] != null && summary[field] > limits[key]) {
        violations.push({ workload: name, check: key, limit: limits[key], actual: summary[field] })
      }
    }
  }
  return violations
}

// Frame times arrive as one number per line or JSON lines carrying
// ms / frame_ms / duration_ms, which covers the shapes the desktop harness
// and simple probes emit.
export function parseFrameTimes(text) {
  const values = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      values.push(Number(trimmed))
      continue
    }
    try {
      const parsed = JSON.parse(trimmed)
      const value = parsed.ms ?? parsed.frame_ms ?? parsed.duration_ms
      if (Number.isFinite(value) && value >= 0) values.push(value)
    } catch {
      // Non-frame log lines around the samples are expected; skip them.
    }
  }
  return values
}

// The daemon history workload prints one JSON object per page:
// {"workload": "...", "rpc_ms": n, "response_bytes": n, "entries": n}
export function parseHistoryBench(text) {
  const grouped = {}
  for (const line of text.split(/\r?\n/)) {
    const start = line.indexOf('{')
    if (start < 0) continue
    try {
      const parsed = JSON.parse(line.slice(start))
      if (typeof parsed.workload === 'string' && Number.isFinite(parsed.rpc_ms) && parsed.rpc_ms >= 0) {
        ;(grouped[parsed.workload] ??= []).push(parsed)
      }
    } catch {
      // Compiler and test-runner chatter around the JSON lines is expected.
    }
  }
  return grouped
}

function gitField(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

export function captureEnvironment() {
  const cpus = os.cpus()
  return {
    platform: os.platform(),
    os_release: os.release(),
    arch: os.arch(),
    cpu_model: cpus[0]?.model ?? null,
    cpu_count: cpus.length,
    total_memory_bytes: os.totalmem(),
    node_version: process.version,
    git_commit: gitField(['rev-parse', 'HEAD']),
    // Unknown (not a checkout, git missing) stays null. Reporting a clean
    // tree we never checked would make the provenance lie.
    git_dirty: (() => {
      const status = gitField(['status', '--porcelain'])
      return status == null ? null : status.length > 0
    })(),
  }
}

// Windows has no Unix ps. Read all agents in one invocation so the sampling
// overhead does not grow by one PowerShell startup for every simulated agent.
function sampleWindows(pids) {
  const rows = new Map()
  const ids = pids.filter(pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff)
  if (ids.length) {
    const command = `Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue |
      ForEach-Object { "$($_.Id) $($_.WorkingSet64) $($_.TotalProcessorTime.Ticks)" }`
    try {
      const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 10000,
      })
      for (const line of output.trim().split(/\r?\n/)) {
        const [id, rss, ticks] = line.trim().split(/\s+/).map(Number)
        if (Number.isFinite(rss)) {
          rows.set(id, { rss_bytes: rss, pss_bytes: null, cpu_ms: Number.isFinite(ticks) ? round(ticks / 10000) : null, context_switches: null })
        }
      }
    } catch {
      // Missing counters stay unavailable, as on Linux and macOS.
    }
  }
  return pids.map(pid => rows.get(pid) ?? { rss_bytes: null, pss_bytes: null, cpu_ms: null, context_switches: null })
}

function sampleAgents(children) {
  const pids = children.map(child => child.pid)
  return process.platform === 'win32' ? sampleWindows(pids) : pids.map(sampleProcess)
}

export function sampleProcess(pid) {
  if (process.platform === 'win32') return sampleWindows([pid])[0]
  if (process.platform === 'linux') {
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8')
      const rssKb = Number(status.match(/^VmRSS:\s+(\d+)\s+kB/m)?.[1])
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      const ticksPerSecond = 100
      const cpuMs = ((Number(fields[11]) + Number(fields[12])) / ticksPerSecond) * 1000
      // Wakeup proxy for the idle budget: voluntary plus nonvoluntary
      // context switches over the window. Linux only; null elsewhere.
      const voluntary = Number(status.match(/^voluntary_ctxt_switches:\s+(\d+)/m)?.[1])
      const nonvoluntary = Number(status.match(/^nonvoluntary_ctxt_switches:\s+(\d+)/m)?.[1])
      const contextSwitches =
        Number.isFinite(voluntary) && Number.isFinite(nonvoluntary) ? voluntary + nonvoluntary : null
      let pssBytes = null
      try {
        const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8')
        const pssKb = Number(rollup.match(/^Pss:\s+(\d+)\s+kB/m)?.[1])
        if (Number.isFinite(pssKb)) pssBytes = pssKb * 1024
      } catch {
        pssBytes = null
      }
      return {
        rss_bytes: Number.isFinite(rssKb) ? rssKb * 1024 : null,
        pss_bytes: pssBytes,
        cpu_ms: Number.isFinite(cpuMs) ? round(cpuMs) : null,
        context_switches: contextSwitches,
      }
    } catch {
      return { rss_bytes: null, pss_bytes: null, cpu_ms: null, context_switches: null }
    }
  }
  try {
    const out = execFileSync('ps', ['-o', 'rss=,time=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const [rssKb, time] = out.split(/\s+/)
    const parts = (time ?? '').split(':').map(Number)
    const cpuSeconds =
      parts.length === 3
        ? parts[0] * 3600 + parts[1] * 60 + parts[2]
        : parts.length === 2
          ? parts[0] * 60 + parts[1]
          : null
    return {
      rss_bytes: Number.isFinite(Number(rssKb)) ? Number(rssKb) * 1024 : null,
      pss_bytes: null,
      cpu_ms: cpuSeconds == null ? null : round(cpuSeconds * 1000),
      context_switches: null,
    }
  } catch {
    return { rss_bytes: null, pss_bytes: null, cpu_ms: null, context_switches: null }
  }
}

const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms))

function waitForExit(child, timeoutMs) {
  return new Promise(resolvePromise => {
    if (child.exitCode != null || child.signalCode != null) {
      resolvePromise(true)
      return
    }
    const timer = setTimeout(() => resolvePromise(false), timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolvePromise(true)
    })
  })
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Terminate and prove cleanup: a baseline that leaks the process it measured
// poisons every later run on the machine.
async function terminateAndVerify(child, graceMs = 5000) {
  const started = performance.now()
  if (child.exitCode == null && child.signalCode == null) {
    child.kill('SIGTERM')
    if (!(await waitForExit(child, graceMs))) {
      child.kill('SIGKILL')
      await waitForExit(child, graceMs)
    }
  }
  return { cleanup_ms: round(performance.now() - started), orphaned: pidAlive(child.pid) }
}

// Cold startup (spawn to ready pattern, or to exit for short-lived
// commands), then an idle/soak window sampled for CPU and RSS, then cleanup.
export async function measureExec({ command, args = [], readyPattern = null, readyTimeoutMs = 30_000, idleSeconds = 2, soakSeconds = 0, env = {} }) {
  const windowSeconds = Math.max(idleSeconds, soakSeconds)
  const started = performance.now()
  const child = spawn(command, args, {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  // Keep only a tail for the ready pattern. A 24 to 72 hour soak against a
  // chatty daemon must not accumulate its whole log in this process.
  let outputTail = ''
  let outputBytes = 0
  let readyAt = null
  const onData = chunk => {
    outputBytes += chunk.length
    outputTail = (outputTail + chunk).slice(-65_536)
    if (readyPattern && readyAt == null && readyPattern.test(outputTail)) {
      readyAt = performance.now()
    }
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  const spawnError = new Promise(resolvePromise => child.once('error', resolvePromise))
  const exited = new Promise(resolvePromise => child.once('exit', resolvePromise))
  // Readiness gets its own deadline, independent of the idle or soak
  // window: a daemon that never prints its ready marker fails in seconds,
  // not after a day-long soak window, and never publishes a startup number
  // for a marker that was not seen.
  const deadline = started + readyTimeoutMs
  while (readyAt == null && child.exitCode == null && performance.now() < deadline) {
    const error = await Promise.race([spawnError, sleep(10).then(() => null)])
    if (error) {
      await terminateAndVerify(child).catch(() => null)
      throw error
    }
    if (!readyPattern) break
  }
  if (readyPattern && readyAt == null) {
    const reason = child.exitCode == null ? `within ${readyTimeoutMs}ms` : `before exit (code ${child.exitCode})`
    await terminateAndVerify(child)
    await exited
    throw new Error(`ready pattern ${readyPattern} not seen ${reason}; no startup sample recorded`)
  }
  const startupMs = round((readyAt ?? performance.now()) - started)
  const samples = []
  let idle = null
  if (child.exitCode == null && windowSeconds > 0) {
    const first = sampleProcess(child.pid)
    const windowStart = performance.now()
    const sampleEveryMs = Math.max(250, Math.min(60_000, (windowSeconds * 1000) / 10))
    while (performance.now() - windowStart < windowSeconds * 1000 && child.exitCode == null) {
      await sleep(Math.min(sampleEveryMs, windowSeconds * 1000 - (performance.now() - windowStart)))
      const sample = sampleProcess(child.pid)
      samples.push({ at_ms: round(performance.now() - windowStart), ...sample })
    }
    const last = samples[samples.length - 1] ?? first
    const wallMs = performance.now() - windowStart
    const cpuDeltaMs =
      first.cpu_ms != null && last.cpu_ms != null ? round(last.cpu_ms - first.cpu_ms) : null
    const switchDelta =
      first.context_switches != null && last.context_switches != null
        ? last.context_switches - first.context_switches
        : null
    idle = {
      window_ms: round(wallMs),
      cpu_ms: cpuDeltaMs,
      cpu_percent_one_core: cpuDeltaMs == null ? null : round((cpuDeltaMs / wallMs) * 100, 2),
      rss_bytes: last.rss_bytes,
      pss_bytes: last.pss_bytes,
      context_switches: switchDelta,
      context_switches_per_second:
        switchDelta == null ? null : round((switchDelta / wallMs) * 1000, 2),
      samples,
    }
  }
  const cleanup = await terminateAndVerify(child)
  await exited
  return {
    startup_ms: startupMs,
    ready_matched: readyPattern ? readyAt != null : null,
    output_bytes: outputBytes,
    idle,
    ...cleanup,
    exit_code: child.exitCode,
  }
}

// Simulated agents: deterministic periodic work in separate processes, so
// their cost is never folded into the application process numbers. This
// stands in for provider processes for capacity shape only; it says nothing
// about a real provider's footprint.
const AGENT_SOURCE = `
let acc = 0
const tick = () => {
  const end = Date.now() + 5
  while (Date.now() < end) { for (let i = 0; i < 10000; i++) acc += Math.sqrt(i + acc % 97) }
  setTimeout(tick, 95)
}
console.log('ready')
tick()
process.on('SIGTERM', () => process.exit(0))
`

export async function measureSimulatedAgents(count, seconds) {
  const started = performance.now()
  const children = []
  try {
    for (let index = 0; index < count; index++) {
      children.push(
        spawn(process.execPath, ['-e', AGENT_SOURCE], { stdio: ['ignore', 'pipe', 'ignore'] }),
      )
    }
    await Promise.all(
      children.map(
        child =>
          new Promise((resolvePromise, reject) => {
            child.stdout.once('data', resolvePromise)
            child.once('error', reject)
            child.once('exit', code => reject(new Error(`simulated agent exited early (${code})`)))
          }),
      ),
    )
    const startupMs = round(performance.now() - started)
    const before = sampleAgents(children)
    const windowStart = performance.now()
    await sleep(seconds * 1000)
    const after = sampleAgents(children)
    const wallMs = performance.now() - windowStart
    const sum = (rows, field) =>
      rows.every(row => row[field] != null)
        ? rows.reduce((total, row) => total + row[field], 0)
        : null
    const cpuBefore = sum(before, 'cpu_ms')
    const cpuAfter = sum(after, 'cpu_ms')
    const cpuDeltaMs = cpuBefore != null && cpuAfter != null ? round(cpuAfter - cpuBefore) : null
    const result = {
      agents: count,
      startup_ms: startupMs,
      window_ms: round(wallMs),
      aggregate_rss_bytes: sum(after, 'rss_bytes'),
      aggregate_pss_bytes: sum(after, 'pss_bytes'),
      aggregate_cpu_ms: cpuDeltaMs,
      cpu_percent_one_core: cpuDeltaMs == null ? null : round((cpuDeltaMs / wallMs) * 100, 2),
    }
    const cleanups = await Promise.all(children.map(child => terminateAndVerify(child)))
    result.cleanup_ms = round(Math.max(...cleanups.map(row => row.cleanup_ms)))
    result.orphaned = cleanups.filter(row => row.orphaned).length
    return result
  } catch (error) {
    await Promise.all(children.map(child => terminateAndVerify(child).catch(() => null)))
    throw error
  }
}

// TCP connect latency to a daemon endpoint. Over a tailnet or from a phone
// this is the transport floor under every RPC; it is not an RPC measurement
// and is labelled as connect latency in the report.
export async function measureConnect(host, port, repetitions, timeoutMs = 10_000) {
  const samples = []
  for (let index = 0; index < repetitions; index++) {
    const started = performance.now()
    await new Promise((resolvePromise, reject) => {
      const socket = net.connect({ host, port })
      // A dead tailnet endpoint drops SYNs instead of refusing them. Without
      // a timeout the baseline hangs instead of reporting the failure.
      socket.setTimeout(timeoutMs, () => {
        socket.destroy()
        reject(new Error(`connect to ${host}:${port} timed out after ${timeoutMs}ms`))
      })
      socket.once('connect', () => {
        samples.push(round(performance.now() - started))
        socket.end()
        resolvePromise()
      })
      socket.once('error', reject)
    })
  }
  return samples
}

// host:port, with bracketed IPv6 ([fd7a::1]:1234) for tailnet endpoints,
// where a naive split on ':' would shred the address.
export function parseConnectEndpoint(text) {
  const bracketed = /^\[(.+)\]:(\d+)$/.exec(text ?? '')
  const plain = bracketed ? null : /^([^:]+):(\d+)$/.exec(text ?? '')
  const match = bracketed ?? plain
  if (!match) throw new Error(`--connect needs host:port or [ipv6]:port, got: ${text}`)
  const port = Number(match[2])
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`--connect port out of range: ${match[2]}`)
  }
  return { host: match[1], port }
}

// Deterministic synthetic transcript, sized like the daemon history
// workload: paging and serializing recent / earlier / full pages in process.
// A cached-open proxy for the data path, not a rendered transcript.
export function measureTranscriptPages(entries = 2000) {
  const transcript = Array.from({ length: entries }, (_, index) => ({
    seq: index + 1,
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Entry ${index}: ${'readable output '.repeat(40)}`,
  }))
  // One untimed pass first: this is the cached-open path, not first-touch JIT.
  JSON.stringify(transcript)
  const page = limit => {
    const rows = limit == null ? transcript : transcript.slice(-limit)
    const started = performance.now()
    const serialized = JSON.stringify(rows)
    return { ms: round(performance.now() - started), bytes: serialized.length, entries: rows.length }
  }
  return {
    'transcript-recent-60': page(60),
    'transcript-earlier-120': page(120),
    'transcript-full': page(null),
  }
}

function workload(unit, raw, extra = {}) {
  return { unit, raw, summary: summarize(raw), ...extra }
}

export async function buildReport(options) {
  // Ingest files are parsed before anything spawns: an empty capture fails
  // in seconds instead of after a soak, and never publishes as a baseline.
  const frameSamples = options.frameTimesFile
    ? parseFrameTimes(readFileSync(options.frameTimesFile, 'utf8'))
    : null
  if (frameSamples && frameSamples.length === 0) {
    throw new Error(`no frame samples found in ${options.frameTimesFile}`)
  }
  const historyRows = options.historyBenchFile
    ? parseHistoryBench(readFileSync(options.historyBenchFile, 'utf8'))
    : null
  if (historyRows && Object.keys(historyRows).length === 0) {
    throw new Error(`no history bench rows found in ${options.historyBenchFile}`)
  }
  const workloads = {}
  const limitations = [
    'Simulated agents stand in for provider processes for capacity shape only.',
    'Connect latency is the TCP transport floor, not a full RPC round trip.',
    'Synthetic transcript pages measure the in-process data path, not a rendered UI.',
    'Frame, mobile, tailnet, packaged-app, and long-duration numbers require runs under those conditions; the condition label records where a report was taken, it does not upgrade a local run into one.',
  ]
  if (process.platform === 'win32') {
    limitations.push('Windows reports working set and process CPU time. PowerShell sampling adds time to the measured window, especially on short runs. PSS is unavailable.')
  }
  if (options.exec) {
    const runs = []
    for (let index = 0; index < options.runs; index++) {
      runs.push(
        await measureExec({
          command: options.exec,
          args: options.execArgs,
          readyPattern: options.readyPattern ? new RegExp(options.readyPattern) : null,
          idleSeconds: options.idleSeconds,
          soakSeconds: options.soakSeconds,
        }),
      )
    }
    workloads['app-cold-startup-ms'] = workload('ms', runs.map(run => run.startup_ms), { runs })
    workloads['app-idle-cpu-percent-one-core'] = workload(
      'percent',
      runs.map(run => run.idle?.cpu_percent_one_core).filter(Number.isFinite),
    )
    workloads['app-idle-rss-bytes'] = workload(
      'bytes',
      runs.map(run => run.idle?.rss_bytes).filter(Number.isFinite),
    )
    const pssSamples = runs.map(run => run.idle?.pss_bytes).filter(Number.isFinite)
    if (pssSamples.length) workloads['app-idle-pss-bytes'] = workload('bytes', pssSamples)
    const switchRates = runs
      .map(run => run.idle?.context_switches_per_second)
      .filter(Number.isFinite)
    if (switchRates.length) {
      workloads['app-idle-context-switches-per-second'] = workload('per_second', switchRates)
    }
    workloads['app-cleanup-ms'] = workload('ms', runs.map(run => run.cleanup_ms), {
      orphaned_processes: runs.filter(run => run.orphaned).length,
    })
  }
  if (options.connect) {
    const { host, port } = parseConnectEndpoint(options.connect)
    const samples = await measureConnect(host, port, options.runs)
    workloads['daemon-connect-ms'] = workload('ms', samples, { endpoint: options.connect })
  }
  for (const count of options.agents) {
    const runs = []
    for (let index = 0; index < options.runs; index++) {
      runs.push(await measureSimulatedAgents(count, options.agentSeconds))
    }
    workloads[`simulated-agents-${count}-rss-bytes`] = workload(
      'bytes',
      runs.map(run => run.aggregate_rss_bytes).filter(Number.isFinite),
      { runs },
    )
    const agentPss = runs.map(run => run.aggregate_pss_bytes).filter(Number.isFinite)
    if (agentPss.length) {
      workloads[`simulated-agents-${count}-pss-bytes`] = workload('bytes', agentPss)
    }
    workloads[`simulated-agents-${count}-cpu-percent-one-core`] = workload(
      'percent',
      runs.map(run => run.cpu_percent_one_core).filter(Number.isFinite),
    )
    workloads[`simulated-agents-${count}-startup-ms`] = workload(
      'ms',
      runs.map(run => run.startup_ms),
    )
  }
  if (options.transcriptEntries > 0) {
    const pages = {}
    for (let index = 0; index < options.runs; index++) {
      for (const [name, result] of Object.entries(measureTranscriptPages(options.transcriptEntries))) {
        ;(pages[name] ??= { raw: [], bytes: result.bytes, entries: result.entries }).raw.push(result.ms)
      }
    }
    for (const [name, page] of Object.entries(pages)) {
      workloads[`${name}-ms`] = workload('ms', page.raw, {
        response_bytes: page.bytes,
        entries: page.entries,
      })
    }
  }
  if (options.frameTimesFile) {
    const frames = frameSamples
    workloads['frame-ms'] = workload('ms', frames, {
      gaps_over_16_7ms: frames.filter(value => value > 16.7).length,
      gaps_over_33ms: frames.filter(value => value > 33).length,
      source_file: options.frameTimesFile,
    })
  }
  if (options.historyBenchFile) {
    const grouped = historyRows
    for (const [name, rows] of Object.entries(grouped)) {
      workloads[`history-${name}-rpc-ms`] = workload(
        'ms',
        rows.map(row => row.rpc_ms),
        {
          response_bytes: rows.map(row => row.response_bytes ?? null),
          entries: rows.map(row => row.entries ?? null),
          source_file: options.historyBenchFile,
        },
      )
    }
  }
  return {
    schema: 1,
    label: options.label,
    condition: options.condition,
    build_mode: options.buildMode,
    generated_at: new Date().toISOString(),
    environment: captureEnvironment(),
    fixtures: {
      repetitions: options.runs,
      simulated_agent_counts: options.agents,
      simulated_agent_window_seconds: options.agentSeconds,
      transcript_entries: options.transcriptEntries,
      idle_seconds: options.idleSeconds,
      soak_seconds: options.soakSeconds,
      exec: options.exec,
      connect_endpoint: options.connect,
    },
    workloads,
    limitations,
  }
}

export function parseArgs(argv) {
  const options = {
    label: 'baseline',
    condition: 'local',
    buildMode: 'unknown',
    runs: 3,
    agents: [1, 5, 10, 20],
    agentSeconds: 2,
    transcriptEntries: 2000,
    idleSeconds: 2,
    soakSeconds: 0,
    exec: null,
    execArgs: [],
    readyPattern: null,
    connect: null,
    frameTimesFile: null,
    historyBenchFile: null,
    thresholdsFile: null,
    out: null,
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (index >= argv.length) throw new Error(`${arg} needs a value`)
      return argv[index]
    }
    switch (arg) {
      case '--label': options.label = next(); break
      case '--condition': options.condition = next(); break
      case '--build-mode': options.buildMode = next(); break
      case '--runs': options.runs = Number(next()); break
      case '--agents':
        options.agents = next().split(',').filter(Boolean).map(Number)
        break
      case '--agent-seconds': options.agentSeconds = Number(next()); break
      case '--transcript-entries': options.transcriptEntries = Number(next()); break
      case '--idle-seconds': options.idleSeconds = Number(next()); break
      case '--soak-seconds': options.soakSeconds = Number(next()); break
      case '--exec': options.exec = next(); break
      case '--exec-arg': options.execArgs.push(next()); break
      case '--ready-pattern': options.readyPattern = next(); break
      case '--connect': options.connect = next(); break
      case '--frame-times-file': options.frameTimesFile = next(); break
      case '--history-bench-file': options.historyBenchFile = next(); break
      case '--thresholds': options.thresholdsFile = next(); break
      case '--out': options.out = next(); break
      case '--help':
        console.log(
          'Usage: node scripts/perf-baseline.mjs [--label name] [--condition local|mobile|tailnet|ci] ' +
            '[--build-mode release|debug] [--runs n] [--agents 1,5,10,20] [--agent-seconds n] ' +
            '[--transcript-entries n] [--exec path [--exec-arg value]... [--ready-pattern regex] ' +
            '[--idle-seconds n] [--soak-seconds n]] [--connect host:port] ' +
            '[--frame-times-file path] [--history-bench-file path] [--thresholds path] [--out path]',
        )
        process.exit(0)
        break
      default:
        throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (!Number.isInteger(options.runs) || options.runs < 1) throw new Error('--runs must be a positive integer')
  if (options.agents.some(count => !Number.isInteger(count) || count < 1)) {
    throw new Error('--agents must be positive integers')
  }
  // A NaN or negative window would otherwise produce empty workloads that
  // look like measurements. Fail before anything is spawned.
  for (const [flag, value, allowZero] of [
    ['--agent-seconds', options.agentSeconds, false],
    ['--idle-seconds', options.idleSeconds, true],
    ['--soak-seconds', options.soakSeconds, true],
  ]) {
    if (!Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
      throw new Error(`${flag} must be a ${allowZero ? 'non-negative' : 'positive'} number`)
    }
  }
  if (!Number.isInteger(options.transcriptEntries) || options.transcriptEntries < 0) {
    throw new Error('--transcript-entries must be a non-negative integer')
  }
  if (options.connect) parseConnectEndpoint(options.connect)
  return options
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2))
  const thresholds = options.thresholdsFile
    ? validateThresholds(JSON.parse(readFileSync(options.thresholdsFile, 'utf8')))
    : null
  const report = await buildReport(options)
  if (thresholds) {
    report.thresholds = { file: options.thresholdsFile, violations: evaluateThresholds(report.workloads, thresholds) }
  }
  const text = `${JSON.stringify(report, null, 2)}\n`
  if (options.out) writeFileSync(options.out, text)
  process.stdout.write(text)
  if (report.thresholds?.violations.length) process.exit(2)
}
