import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BLOCKING = new Set(['high', 'critical'])
const SEVERITY = new Map([['low', 0], ['moderate', 1], ['medium', 1], ['high', 2], ['critical', 3]])

export const TARGETS = [
  { name: 'apps/gpuix', directory: 'apps/gpuix', manifest: 'package.json', lockfile: 'pnpm-lock.yaml', scanner: 'pnpm', args: ['audit', '--json'] },
  { name: 'apps/mobile', directory: 'apps/mobile', manifest: 'package.json', lockfile: 'pnpm-lock.yaml', scanner: 'pnpm', args: ['audit', '--json'] },
  { name: 'crates/koko-drivers/src/cursor/sdk', directory: 'crates/koko-drivers/src/cursor/sdk', manifest: 'package.json', lockfile: 'package-lock.json', scanner: 'npm', args: ['audit', '--json', '--package-lock-only'] },
]

export class AdvisoryGateError extends Error {
  constructor(message, code, evidence, target) {
    super(message)
    this.name = 'AdvisoryGateError'
    this.code = code
    this.evidence = evidence
    this.target = target
  }
}

function date(value, field) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`${field} must be an ISO date (YYYY-MM-DD)`)
  }
  const parsed = new Date(`${value}T00:00:00Z`)
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`${field} must be a real ISO date (YYYY-MM-DD)`)
  }
  return value
}

export function validateExceptions(input, today = new Date().toISOString().slice(0, 10)) {
  const entries = Array.isArray(input) ? input : input?.exceptions
  if (!Array.isArray(entries)) throw new Error('advisory exceptions must be an array')
  date(today, 'today')
  return entries.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`exception ${index + 1} must be an object`)
    for (const field of ['id', 'package', 'owner', 'reason']) {
      if (typeof entry[field] !== 'string' || !entry[field].trim()) throw new Error(`exception ${index + 1} requires ${field}`)
    }
    const reviewedAt = date(entry.reviewedAt, `exception ${index + 1}.reviewedAt`)
    const expires = date(entry.expires, `exception ${index + 1}.expires`)
    if (reviewedAt > today) throw new Error(`exception ${index + 1} reviewedAt is in the future`)
    if (expires <= reviewedAt) throw new Error(`exception ${index + 1} expires on or before reviewedAt`)
    if (expires <= today) throw new Error(`exception ${index + 1} expired on ${expires}`)
    return { id: entry.id.trim(), package: entry.package.trim(), owner: entry.owner.trim(), reason: entry.reason.trim(), reviewedAt, expires }
  })
}

function advisoryId(via, name, range) {
  if (via && typeof via === 'object') return String(via.source ?? via.id ?? via.url ?? `${name}@${range ?? '*'}`)
  if (via != null) return String(via)
  return `${name}@${range ?? '*'}`
}

function finding(name, record, via) {
  const detail = via && typeof via === 'object' ? via : {}
  return {
    package: name,
    id: advisoryId(via, name, detail.range ?? record.range),
    severity: String(detail.severity ?? record.severity ?? '').toLowerCase(),
    direct: record.isDirect === true,
  }
}

export function parseAuditReport(raw, target = 'unknown') {
  let report
  try {
    report = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch {
    throw new AdvisoryGateError(`scanner returned invalid JSON for ${target}`, 'SCANNER_INVALID_JSON', null, target)
  }
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new AdvisoryGateError(`scanner returned an invalid report for ${target}`, 'SCANNER_INVALID_REPORT', null, target)
  }
  if (report.error) {
    throw new AdvisoryGateError(`dependency registry rejected the audit for ${target}`, 'REGISTRY_ERROR', null, target)
  }
  const hasVulnerabilities = Object.hasOwn(report, 'vulnerabilities')
  const hasAdvisories = Object.hasOwn(report, 'advisories')
  if (!hasVulnerabilities && !hasAdvisories) {
    throw new AdvisoryGateError(`scanner returned an invalid report for ${target}`, 'SCANNER_INVALID_REPORT', null, target)
  }
  if ((hasVulnerabilities && (!report.vulnerabilities || typeof report.vulnerabilities !== 'object' || Array.isArray(report.vulnerabilities))) ||
      (hasAdvisories && (!report.advisories || typeof report.advisories !== 'object' || Array.isArray(report.advisories)))) {
    throw new AdvisoryGateError(`scanner returned an invalid report for ${target}`, 'SCANNER_INVALID_REPORT', null, target)
  }
  const findings = []
  if (report.vulnerabilities && typeof report.vulnerabilities === 'object') {
    for (const [name, record] of Object.entries(report.vulnerabilities)) {
      if (!record || typeof record !== 'object') continue
      const via = Array.isArray(record.via) ? record.via : []
      if (via.length === 0) findings.push(finding(name, record, null))
      else for (const item of via) findings.push(finding(name, record, item))
    }
  }
  if (report.advisories && typeof report.advisories === 'object') {
    for (const advisory of Object.values(report.advisories)) {
      if (!advisory || typeof advisory !== 'object') continue
      findings.push({
        package: String(advisory.module_name ?? advisory.name ?? ''),
        id: String(advisory.id ?? advisory.url ?? advisory.module_name ?? ''),
        severity: String(advisory.severity ?? '').toLowerCase(),
        direct: advisory.isDirect === true,
      })
    }
  }
  for (const item of findings) {
    if (!item.package || !item.id || !SEVERITY.has(item.severity)) {
      throw new AdvisoryGateError(`scanner returned an unsupported advisory record for ${target}`, 'SCANNER_INVALID_REPORT', null, target)
    }
  }
  return [...new Map(findings.map(item => [`${item.package}\0${item.id}\0${item.severity}`, item])).values()]
}

function redactedFinding(target, item, exception) {
  return { target, package: item.package, id: item.id, severity: item.severity, direct: item.direct, excepted: Boolean(exception) }
}

function baseEvidence(today, scans = []) {
  return { schemaVersion: 1, generatedOn: today, threshold: 'high', scans, blocked: [], exceptions: [] }
}

function scanErrorEvidence(today, scans, error) {
  return { ...baseEvidence(today, scans), status: 'error', error: { code: error.code, target: error.target } }
}

export function evaluateFindings(scans, exceptions, today = new Date().toISOString().slice(0, 10)) {
  const blocked = []
  const evidenceScans = scans.map(({ target, findings }) => {
    const redacted = findings.map(item => {
      const exception = exceptions.find(entry => entry.id === item.id && entry.package === item.package)
      if (BLOCKING.has(item.severity) && !exception) blocked.push(redactedFinding(target, item, null))
      return redactedFinding(target, item, exception)
    })
    return { target, findings: redacted }
  })
  return { ...baseEvidence(today, evidenceScans), status: blocked.length ? 'blocked' : 'passed', blocked, exceptions: exceptions.map(({ id, package: name, expires }) => ({ id, package: name, expires })) }
}

function loadJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`could not read ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function runScanner(target, root, runner) {
  if (runner) return runner(target)
  try {
    const stdout = execFileSync(target.scanner, target.args, {
      cwd: resolve(root, target.directory), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024,
    })
    return { status: 0, stdout }
  } catch (error) {
    if (error.stdout) return { status: error.status ?? 1, stdout: String(error.stdout) }
    throw new AdvisoryGateError(`could not run ${target.scanner} for ${target.name}`, 'SCANNER_ERROR', null, target.name)
  }
}

export function runGate({ root = ROOT, targets = TARGETS, exceptions = [], today = new Date().toISOString().slice(0, 10), runScanner: runner } = {}) {
  let validated
  try {
    validated = validateExceptions(exceptions, today)
  } catch (error) {
    const gateError = new AdvisoryGateError(error.message, 'INVALID_EXCEPTION', null)
    gateError.evidence = scanErrorEvidence(today, [], gateError)
    throw gateError
  }
  const scans = []
  for (const target of targets) {
    const manifest = resolve(root, target.directory, target.manifest ?? 'package.json')
    const lockfile = resolve(root, target.directory, target.lockfile)
    if (!existsSync(manifest)) {
      const error = new AdvisoryGateError(`missing manifest for ${target.name}: ${target.manifest ?? 'package.json'}`, 'MISSING_MANIFEST', null, target.name)
      error.evidence = scanErrorEvidence(today, scans, error)
      throw error
    }
    if (!existsSync(lockfile)) {
      const error = new AdvisoryGateError(`missing lockfile for ${target.name}: ${target.lockfile}`, 'MISSING_LOCKFILE', null, target.name)
      error.evidence = scanErrorEvidence(today, scans, error)
      throw error
    }
    let outcome
    try {
      outcome = runScanner(target, root, runner)
    } catch (error) {
      if (error instanceof AdvisoryGateError) {
        error.evidence = scanErrorEvidence(today, scans, error)
        throw error
      }
      const wrapped = new AdvisoryGateError(`scanner failed for ${target.name}`, 'SCANNER_ERROR', null, target.name)
      wrapped.evidence = scanErrorEvidence(today, scans, wrapped)
      throw wrapped
    }
    let findings
    try {
      findings = parseAuditReport(outcome.stdout, target.name)
    } catch (error) {
      if (error instanceof AdvisoryGateError) {
        error.evidence = scanErrorEvidence(today, scans, error)
        throw error
      }
      throw error
    }
    if (outcome.status !== 0 && findings.length === 0) {
      const error = new AdvisoryGateError(`scanner failed for ${target.name}`, 'SCANNER_ERROR', null, target.name)
      error.evidence = scanErrorEvidence(today, scans, error)
      throw error
    }
    scans.push({ target: target.name, findings })
  }
  const evidence = evaluateFindings(scans, validated, today)
  if (evidence.blocked.length) {
    throw new AdvisoryGateError(`JavaScript advisory gate blocked ${evidence.blocked.length} high/critical finding(s)`, 'BLOCKED_ADVISORIES', evidence)
  }
  return evidence
}

function parseArgs(args) {
  const options = { evidence: resolve(ROOT, '.koko-artifacts/js-advisories.json'), exceptions: resolve(ROOT, 'security/js-advisory-exceptions.json') }
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--evidence' || args[i] === '--exceptions' || args[i] === '--today') options[args[i].slice(2)] = args[++i]
    else throw new Error(`unknown option: ${args[i]}`)
  }
  return options
}
function writeEvidence(file, evidence) {
  const destination = resolve(ROOT, file)
  mkdirSync(dirname(destination), { recursive: true })
  writeFileSync(destination, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 })
}
export function main(args = process.argv.slice(2)) {
  let options
  try {
    options = parseArgs(args)
    const today = options.today ?? new Date().toISOString().slice(0, 10)
    const exceptions = loadJson(resolve(ROOT, options.exceptions), 'advisory exceptions')
    const evidence = runGate({ today, exceptions })
    writeEvidence(options.evidence, evidence)
    console.log(`JavaScript advisory gate passed: ${evidence.scans.length} lockfiles scanned`)
    return 0
  } catch (error) {
    const evidence = error instanceof AdvisoryGateError ? error.evidence : null
    if (options?.evidence && evidence) {
      try { writeEvidence(options.evidence, evidence) } catch { /* preserve the gate failure */ }
    }
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main()
