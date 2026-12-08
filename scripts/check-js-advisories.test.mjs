import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  AdvisoryGateError,
  TARGETS,
  evaluateFindings,
  parseAuditReport,
  runGate,
  validateExceptions,
} from './check-js-advisories.mjs'

const workflow = readFileSync(new URL('../.github/workflows/security.yml', import.meta.url), 'utf8')

const today = '2026-12-06'
const fixture = JSON.parse(readFileSync(new URL('./fixtures/js-advisory-report.json', import.meta.url)))
const expired = JSON.parse(readFileSync(new URL('./fixtures/js-expired-exceptions.json', import.meta.url)))

function rootWithTargets(targets) {
  const root = mkdtempSync(join(tmpdir(), 'koko-js-advisories-'))
  for (const target of targets) {
    mkdirSync(join(root, target.directory), { recursive: true })
    writeFileSync(join(root, target.directory, target.manifest ?? 'package.json'), '{}')
    writeFileSync(join(root, target.directory, target.lockfile), '{}')
  }
  return root
}

function target(name = 'fixture') {
  return { name, directory: name, lockfile: 'pnpm-lock.yaml', scanner: 'fixture', args: [] }
}

test('a high advisory blocks the gate and evidence contains only redacted fields', () => {
  const one = target()
  const root = rootWithTargets([one])
  try {
    assert.throws(() => runGate({ root, targets: [one], today, runScanner: () => ({ status: 1, stdout: JSON.stringify(fixture) }) }), error => {
      assert.ok(error instanceof AdvisoryGateError)
      assert.equal(error.code, 'BLOCKED_ADVISORIES')
      assert.deepEqual(error.evidence.blocked, [{ target: 'fixture', package: 'fixture-package', id: 'GHSA-fixture-high', severity: 'high', direct: true, excepted: false }])
      assert.equal(JSON.stringify(error.evidence).includes('"range"'), false)
      return true
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a reviewed, unexpired exception allows the matching advisory', () => {
  const one = target()
  const root = rootWithTargets([one])
  try {
    const evidence = runGate({
      root,
      targets: [one],
      today,
      exceptions: [{ id: 'GHSA-fixture-high', package: 'fixture-package', reviewedAt: '2026-12-01', expires: '2026-12-31', owner: 'security', reason: 'Remediation is scheduled.' }],
      runScanner: () => ({ status: 1, stdout: JSON.stringify(fixture) }),
    })
    assert.equal(evidence.status, 'passed')
    assert.deepEqual(evidence.exceptions, [{ id: 'GHSA-fixture-high', package: 'fixture-package', expires: '2026-12-31' }])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('expired exceptions fail before scanning', () => {
  const one = target()
  const root = rootWithTargets([one])
  try {
    assert.throws(() => runGate({ root, targets: [one], today, exceptions: expired, runScanner: () => { throw new Error('must not scan') } }), error => {
      assert.equal(error.code, 'INVALID_EXCEPTION')
      assert.match(error.message, /expired on 2026-12-05/)
      return true
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('missing lockfiles and scanner failures are blocking errors', () => {
  const one = target()
  const root = mkdtempSync(join(tmpdir(), 'koko-js-advisories-'))
  mkdirSync(join(root, one.directory), { recursive: true })
  writeFileSync(join(root, one.directory, one.manifest ?? 'package.json'), '{}')
  try {
    assert.throws(() => runGate({ root, targets: [one], today, runScanner: () => ({ status: 0, stdout: '{}' }) }), error => error.code === 'MISSING_LOCKFILE')
  } finally { rmSync(root, { recursive: true, force: true }) }

  const second = target('scanner')
  const scannerRoot = rootWithTargets([second])
  try {
    assert.throws(() => runGate({ root: scannerRoot, targets: [second], today, runScanner: () => ({ status: 2, stdout: '' }) }), error => {
      assert.equal(error.code, 'SCANNER_INVALID_JSON')
      assert.equal(error.evidence.error.code, 'SCANNER_INVALID_JSON')
      return true
    })
  } finally { rmSync(scannerRoot, { recursive: true, force: true }) }
})

test('registry errors are distinct from malformed scanner output', () => {
  assert.throws(() => parseAuditReport({ error: { code: 'EAI_AGAIN' } }, 'fixture'), error => error.code === 'REGISTRY_ERROR')
  assert.throws(() => parseAuditReport({ vulnerabilities: null }, 'fixture'), error => error.code === 'SCANNER_INVALID_REPORT')
})

test('all dependency scopes remain in the scanner defaults', () => {
  const report = parseAuditReport({ vulnerabilities: { package: { severity: 'critical', isDirect: false, via: ['CVE-fixture'] } } }, 'fixture')
  assert.deepEqual(report, [{ package: 'package', id: 'CVE-fixture', severity: 'critical', direct: false }])
  const evidence = evaluateFindings([{ target: 'fixture', findings: report }], [], today)

  assert.equal(evidence.status, 'blocked')
  assert.equal(evidence.threshold, 'high')
})
test('security workflow uses the pinned Node 22 runtime and invokes the gate', () => {
  assert.match(workflow, /actions\/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020/)
  assert.match(workflow, /node-version: 22/)
  assert.match(workflow, /node scripts\/check-js-advisories\.mjs/)
  assert.deepEqual(TARGETS.map(target => [target.directory, target.lockfile]), [
    ['apps/gpuix', 'pnpm-lock.yaml'],
    ['apps/mobile', 'pnpm-lock.yaml'],
    ['crates/koko-drivers/src/cursor/sdk', 'package-lock.json'],
  ])
  assert.equal(TARGETS.some(target => target.args.includes('--prod')), false)
})

test('exception dates are reviewed and strictly expiring', () => {
  assert.throws(() => validateExceptions([{ id: 'x', package: 'p', reviewedAt: today, expires: today, owner: 'security', reason: 'reason' }], today), /expires on or before reviewedAt/)
  assert.throws(() => validateExceptions([{ id: 'x', package: 'p', reviewedAt: '2026-12-07', expires: '2026-12-31', owner: 'security', reason: 'reason' }], today), /future/)
})
