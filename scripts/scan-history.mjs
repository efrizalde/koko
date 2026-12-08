import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

function option(name, fallback) {
  const index = process.argv.indexOf(name)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}`)
  return value
}

function safeInteger(value) {
  return Number.isInteger(value) ? value : null
}

function safeFinding(finding) {
  return {
    commit: typeof finding.Commit === 'string' ? finding.Commit : null,
    file: typeof finding.File === 'string' ? finding.File : null,
    ruleId: typeof finding.RuleID === 'string' ? finding.RuleID : null,
    startLine: safeInteger(finding.StartLine),
    endLine: safeInteger(finding.EndLine),
    startColumn: safeInteger(finding.StartColumn),
    endColumn: safeInteger(finding.EndColumn),
  }
}

const source = path.resolve(option('--source', root))
const evidencePath = path.resolve(option('--evidence', path.join(source, 'gitleaks-history.json')))
const reportPath = path.join(path.dirname(evidencePath), `gitleaks-report-${process.pid}.json`)
const config = process.argv.includes('--config') ? path.resolve(option('--config')) : null
const binary = process.env.GITLEAKS_BIN || 'gitleaks'
const args = [
  'detect',
  '--source', source,
  '--log-opts=--all',
  '--redact',
  '--no-banner',
  '--exit-code=2',
  '--report-format=json',
  '--report-path', reportPath,
]
if (config) args.push('--config', config)

let result
try {
  result = spawnSync(binary, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
} catch {
  result = { status: null, error: new Error('spawn failed') }
}

let report
let reportError = null
if (existsSync(reportPath)) {
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'))
  } catch {
    reportError = 'invalid-report'
  }
  unlinkSync(reportPath)
} else {
  reportError = 'missing-report'
}

const findings = Array.isArray(report) ? report.map(safeFinding) : []
const scannerError = result?.error || (reportError ? new Error(reportError) : null)
const unexpectedExit = result?.status !== 0 && result?.status !== 2
const error = scannerError ? 'unable-to-run' : reportError || (unexpectedExit ? 'scanner-failed' : null)
const evidence = {
  schemaVersion: 1,
  scanner: { name: 'gitleaks', version: process.env.GITLEAKS_VERSION || 'unknown' },
  findings,
  error,
}
writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')

if (error) {
  console.error('gitleaks failed; inspect the redacted evidence artifact.')
  process.exitCode = 1
} else if (findings.length > 0) {
  console.error(`gitleaks detected ${findings.length} secret(s); inspect the redacted evidence artifact.`)
  process.exitCode = 1
} else {
  console.log('gitleaks history scan passed.')
}

