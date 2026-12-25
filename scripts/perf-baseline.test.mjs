import assert from 'node:assert/strict'
import net from 'node:net'
import { test } from 'node:test'
import {
  buildReport,
  evaluateThresholds,
  measureConnect,
  measureExec,
  measureSimulatedAgents,
  parseArgs,
  parseConnectEndpoint,
  parseFrameTimes,
  parseHistoryBench,
  sampleProcess,
  summarize,
  validateThresholds,
} from './perf-baseline.mjs'

test('summarize reports nearest-rank percentiles and variance', () => {
  const summary = summarize([10, 20, 30, 40, 100])
  assert.equal(summary.count, 5)
  assert.equal(summary.median, 30)
  assert.equal(summary.p95, 100)
  assert.equal(summary.p99, 100)
  assert.equal(summary.min, 10)
  assert.equal(summary.max, 100)
  assert.ok(summary.stdev > 0)
  assert.ok(summary.cv_percent > 0)
  assert.equal(summarize([]), null)
})

test('thresholds flag overruns and missing workloads, pass within limits', () => {
  const workloads = { 'frame-ms': { summary: summarize([10, 12, 40]) } }
  assert.deepEqual(evaluateThresholds(workloads, { 'frame-ms': { median_max: 20 } }), [])
  const violations = evaluateThresholds(workloads, {
    'frame-ms': { p95_max: 33 },
    'app-cold-startup-ms': { median_max: 1000 },
  })
  assert.equal(violations.length, 2)
  assert.equal(violations[0].check, 'p95_max')
  assert.equal(violations[1].check, 'present')
})

test('frame times parse plain and JSON lines, skipping log chatter', () => {
  assert.deepEqual(parseFrameTimes('16.7\n{"frame_ms": 33.4}\nnoise\n{"ms": 8}\n'), [16.7, 33.4, 8])
})

test('history bench lines group by workload through runner chatter', () => {
  const grouped = parseHistoryBench(
    [
      'running 1 test',
      '{"workload":"recent-warm","rpc_ms":32.5,"response_bytes":393770,"entries":60}',
      '{"workload":"recent-warm","rpc_ms":31.0,"response_bytes":393770,"entries":60}',
      '{"workload":"full-warm","rpc_ms":1059.1,"response_bytes":13103669,"entries":2000}',
    ].join('\n'),
  )
  assert.equal(grouped['recent-warm'].length, 2)
  assert.equal(grouped['full-warm'][0].entries, 2000)
})

test('Windows samples the current working set and CPU time and leaves unavailable counters null', { skip: process.platform !== 'win32' }, () => {
  const sample = sampleProcess(process.pid)
  assert.ok(sample.rss_bytes > 0)
  assert.ok(Number.isFinite(sample.cpu_ms) && sample.cpu_ms >= 0)
  assert.equal(sample.pss_bytes, null)
  assert.deepEqual(sampleProcess(-1), { rss_bytes: null, pss_bytes: null, cpu_ms: null, context_switches: null })
})

test('Linux samples context switches as the idle wakeup proxy', { skip: process.platform !== 'linux' }, () => {
  const sample = sampleProcess(process.pid)
  assert.ok(Number.isFinite(sample.context_switches) && sample.context_switches >= 0)
})

test('simulated agents measure aggregate cost and clean up', async () => {
  const result = await measureSimulatedAgents(2, 0.3)
  assert.equal(result.agents, 2)
  assert.ok(result.startup_ms > 0)
  assert.ok(result.aggregate_rss_bytes > 0)
  assert.equal(result.orphaned, 0)
})

test('exec measurement times readiness, idle, and verified cleanup', async () => {
  const result = await measureExec({
    command: process.execPath,
    args: ['-e', "console.log('ready'); setInterval(() => {}, 1000)"],
    readyPattern: /ready/,
    idleSeconds: 0.3,
  })
  assert.ok(result.startup_ms > 0)
  assert.ok(result.idle.rss_bytes > 0)
  if (process.platform === 'linux') {
    assert.ok(result.idle.context_switches >= 0)
    assert.ok(Number.isFinite(result.idle.context_switches_per_second))
  } else {
    assert.equal(result.idle.context_switches_per_second, null)
  }
  assert.equal(result.orphaned, false)
})

test('connect latency measures a listening endpoint', async () => {
  const server = net.createServer(socket => socket.end())
  await new Promise(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise))
  try {
    const samples = await measureConnect('127.0.0.1', server.address().port, 3)
    assert.equal(samples.length, 3)
    assert.ok(samples.every(sample => sample >= 0))
  } finally {
    await new Promise(resolvePromise => server.close(resolvePromise))
  }
})

test('report carries provenance, raw samples, and honest limitations', async () => {
  const report = await buildReport({
    ...parseArgs(['--runs', '1', '--agents', '1', '--agent-seconds', '0.2', '--label', 'test']),
  })
  assert.equal(report.label, 'test')
  assert.ok(report.environment.platform)
  assert.equal(report.fixtures.repetitions, 1)
  assert.ok(report.workloads['simulated-agents-1-rss-bytes'].raw.length === 1)
  assert.ok(report.workloads['transcript-full-ms'].summary.median >= 0)
  assert.ok(report.limitations.some(line => line.includes('Simulated agents')))
  if (process.platform === 'linux') {
    // PSS is sampled per agent; it must surface as a gateable workload,
    // not stay buried in raw runs.
    assert.ok(report.workloads['simulated-agents-1-pss-bytes'].summary.median > 0)
  }
})

test('parseArgs rejects unknown flags and bad repetitions', () => {
  assert.throws(() => parseArgs(['--nope']), /unknown argument/)
  assert.throws(() => parseArgs(['--runs', '0']), /positive integer/)
})

test('bad thresholds fail loudly instead of passing on nothing', () => {
  const workloads = { 'frame-ms': { summary: summarize([999]) } }
  assert.throws(() => evaluateThresholds(workloads, { 'frame-ms': { median_min: 1 } }), /unknown threshold/)
  assert.throws(() => evaluateThresholds(workloads, { 'frame-ms': { median_max: '1' } }), /non-negative number/)
  assert.throws(() => evaluateThresholds(workloads, { 'frame-ms': {} }), /set no limits/)
  assert.throws(() => validateThresholds({}), /set no limits/)
  assert.throws(() => evaluateThresholds(workloads, {}), /set no limits/)
  assert.deepEqual(evaluateThresholds(workloads), [])
  assert.throws(() => validateThresholds([]), /must be an object/)
  assert.throws(() => validateThresholds(null), /must be an object/)
  assert.deepEqual(validateThresholds({ 'frame-ms': { p95_max: 33 } }), { 'frame-ms': { p95_max: 33 } })
})

test('negative frame and RPC samples are corrupt data, not measurements', () => {
  assert.deepEqual(parseFrameTimes('-5\n{"ms": -2}\n16.7\n'), [16.7])
  assert.deepEqual(parseHistoryBench('{"workload":"x","rpc_ms":-3}'), {})
})

test('empty ingest files fail before anything spawns', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'koko-perf-'))
  const frames = join(dir, 'frames.log')
  const history = join(dir, 'history.log')
  writeFileSync(frames, 'noise only\n')
  writeFileSync(history, 'running 1 test\n')
  const base = parseArgs(['--runs', '1', '--agents', '1', '--agent-seconds', '0.1'])
  await assert.rejects(buildReport({ ...base, frameTimesFile: frames }), /no frame samples/)
  await assert.rejects(buildReport({ ...base, historyBenchFile: history }), /no history bench rows/)
})

test('connect endpoint parses host, bracketed IPv6, and rejects bad ports', () => {
  assert.deepEqual(parseConnectEndpoint('daemon.local:4711'), { host: 'daemon.local', port: 4711 })
  assert.deepEqual(parseConnectEndpoint('[fd7a:115c::1]:4711'), { host: 'fd7a:115c::1', port: 4711 })
  assert.throws(() => parseConnectEndpoint('fd7a:115c::1:4711'), /host:port/)
  assert.throws(() => parseConnectEndpoint('daemon.local:70000'), /out of range/)
  assert.throws(() => parseArgs(['--connect', 'daemon.local:nope']), /host:port/)
})

test('connect to a silent endpoint times out instead of hanging', async () => {
  await assert.rejects(measureConnect('10.255.255.1', 65000, 1, 250))
})

test('exec fails fast when the ready pattern never appears', async () => {
  await assert.rejects(
    measureExec({
      command: process.execPath,
      args: ['-e', "console.log('starting'); setInterval(() => {}, 1000)"],
      readyPattern: /ready/,
      readyTimeoutMs: 300,
      idleSeconds: 0.1,
      soakSeconds: 3600,
    }),
    /ready pattern .* not seen within 300ms/,
  )
})

test('exec keeps only an output tail, so a chatty soak cannot grow memory', async () => {
  const result = await measureExec({
    command: process.execPath,
    args: ['-e', "process.stdout.write('x'.repeat(300000)); console.log('ready'); setInterval(() => {}, 1000)"],
    readyPattern: /ready/,
    idleSeconds: 0.2,
  })
  assert.equal(result.ready_matched, true)
  assert.ok(result.output_bytes >= 300000)
  assert.equal(result.orphaned, false)
})

test('parseArgs rejects windows that would fake empty workloads', () => {
  assert.throws(() => parseArgs(['--agent-seconds', 'nope']), /--agent-seconds/)
  assert.throws(() => parseArgs(['--idle-seconds', '-1']), /--idle-seconds/)
  assert.throws(() => parseArgs(['--soak-seconds', 'NaN']), /--soak-seconds/)
  assert.throws(() => parseArgs(['--transcript-entries', '1.5']), /--transcript-entries/)
})
