import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./scan-history.mjs', import.meta.url))

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
}

test('history scan detects a removed synthetic secret without recording its value', (context) => {
  const probe = spawnSync(process.env.GITLEAKS_BIN || 'gitleaks', ['version'], { encoding: 'utf8' })
  if (probe.error || probe.status !== 0) {
    context.skip('gitleaks is unavailable on this platform; CI installs the pinned scanner before this fixture')
    return
  }
  const repo = mkdtempSync(path.join(tmpdir(), 'koko-gitleaks-history-'))
  const evidence = path.join(repo, 'evidence.json')
  const config = path.join(repo, 'gitleaks.toml')
  const token = `KOKO_SYNTHETIC_SECRET_${'A'.repeat(32)}`
  try {
    execFileSync('git', ['init', '--initial-branch', 'main', repo], { stdio: 'ignore' })
    git(repo, ['config', 'user.email', 'fixture@example.invalid'])
    git(repo, ['config', 'user.name', 'Koko fixture'])
    writeFileSync(config, `[[rules]]\nid = "synthetic-history-secret"\ndescription = "Synthetic history fixture"\nregex = '''KOKO_SYNTHETIC_SECRET_[A-Z0-9]{32}'''\nsecretGroup = 0\n`)
    git(repo, ['add', 'gitleaks.toml'])
    git(repo, ['commit', '-m', 'add fixture config'])
    writeFileSync(path.join(repo, 'secret.txt'), `${token}\n`)
    git(repo, ['add', 'secret.txt'])
    git(repo, ['commit', '-m', 'introduce synthetic secret'])
    const leakedCommit = git(repo, ['rev-parse', 'HEAD'])
    unlinkSync(path.join(repo, 'secret.txt'))
    git(repo, ['commit', '-am', 'remove synthetic secret'])
    git(repo, ['branch', 'archived-history', leakedCommit])
    git(repo, ['tag', 'fixture-history', leakedCommit])

    const result = spawnSync(process.execPath, [
      script,
      '--source',
      repo,
      '--config',
      config,
      '--evidence',
      evidence,
    ], { encoding: 'utf8' })
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`)

    const reportText = readFileSync(evidence, 'utf8')
    const report = JSON.parse(reportText)
    assert.equal(report.error, null)
    assert.equal(report.findings.length, 1)
    assert.deepEqual(Object.keys(report.findings[0]).sort(), [
      'commit',
      'endColumn',
      'endLine',
      'file',
      'ruleId',
      'startColumn',
      'startLine',
    ])
    assert.equal(report.findings[0].commit, leakedCommit)
    assert.equal(report.findings[0].file, 'secret.txt')
    assert.equal(report.findings[0].ruleId, 'synthetic-history-secret')
    assert(!reportText.includes(token))
    assert(!reportText.includes('Match'))
    assert(!reportText.includes('Secret'))
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})
